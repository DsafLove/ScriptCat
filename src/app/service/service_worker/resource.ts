import LoggerCore from "@App/app/logger/core";
import Logger from "@App/app/logger/logger";
import {
  getResourceByteSize,
  RESOURCE_CHUNK_BYTES,
  RESOURCE_LIST_PAGE_SIZE,
  type Resource,
  type ResourceChunk,
  type ResourceChunkRequest,
  type ResourceDefinitionLibrary,
  type ResourceHash,
  type ResourceListPage,
  type ResourceType,
  type RuntimeResourceType,
} from "@App/app/repo/resource";
import { ResourceDAO } from "@App/app/repo/resource";
import type { Script, ScriptResource, ScriptResourceByType } from "@App/app/repo/scripts";
import { type IMessageQueue } from "@Packages/message/message_queue";
import { type Group } from "@Packages/message/server";
import type { ResourceBackup } from "@App/pkg/backup/struct";
import { isText } from "@App/pkg/utils/istextorbinary";
import { base64ToBlob, blobToBase64, randNum, sleep } from "@App/pkg/utils/utils";
import { type TDeleteScript } from "../queue";
import { calculateHashFromArrayBuffer } from "@App/pkg/utils/crypto";
import { isBase64, parseUrlSRI, type TUrlSRIInfo } from "./utils";
import { stackAsyncTask } from "@App/pkg/utils/async_queue";
import { blobToUint8Array } from "@App/pkg/utils/datatype";
import { readRawContent } from "@App/pkg/utils/encoding";
import { Semaphore, withTimeoutNotify } from "@App/pkg/utils/concurrency-control";
import { parseResourceDeclaration } from "@App/pkg/utils/resource";

/**
 * 滑动窗口并发上限：同时"已启动、尚未归还槽位"的 fetch 数量。
 * 超过此数量的请求会排队等待槽位释放后再启动，
 * 避免瞬间大量请求冲击同一 server（被误判为 DDoS）。
 */
const MAX_ACTIVE_FETCHES = 5;

/** fetch 启动前的随机抖动范围(ms)，分散对同一 server 的请求时间 */
const FETCH_JITTER_MIN_MS = 100;
const FETCH_JITTER_MAX_MS = 150;

/**
 * 滑动窗口超时(ms)：
 * fetch 启动后若超过此时间仍无响应，提前归还并发槽位，
 * 允许队列中的下一个请求启动——但原 fetch 继续运行，
 * 响应回来后仍会被正常处理。
 *
 * 这是"槽位滑动"而非"取消请求"：
 *   - 慢响应不会阻塞后续请求的启动（需求 3）
 *   - 慢响应最终到达时仍会被处理（需求 4）
 *   - 同时活跃的 fetch 数受 MAX_ACTIVE_FETCHES 控制（需求 1 & 2）
 */
const FETCH_SLOT_SLIDE_TIMEOUT_MS = 800;

/** 资源缓存过期时间(ms)，24小时 */
const RESOURCE_CACHE_TTL_MS = 86_400_000;

/**
 * 滑动窗口并发控制器（Sliding Window Semaphore）。
 * 持有槽位 = "已启动 fetch 且尚未超时或完成"。
 * 超时后槽位提前归还，让下一个 fetch 可以启动，
 * 而超时的 fetch 本身继续跑直到响应或网络错误。
 */
const concurrentFetchSlots = new Semaphore(MAX_ACTIVE_FETCHES);

export class ResourceService {
  logger: Logger;
  resourceDAO: ResourceDAO = new ResourceDAO();
  definitionDAO: ResourceDAO = new ResourceDAO("definition_resource");

  constructor(
    private group: Group,
    private mq: IMessageQueue
  ) {
    this.logger = LoggerCore.logger().with({ service: "resource" });
    this.resourceDAO.enableCache();
    this.definitionDAO.enableCache();
  }

  public async getResource(
    uuid: string,
    url: string,
    type: RuntimeResourceType,
    forceUpdate = false
  ): Promise<Resource | undefined> {
    const u = parseUrlSRI(url);
    const oldResource = await this.getResourceModel(u);

    if (forceUpdate) {
      const updated = await this.updateResource(uuid, u, type, oldResource);
      return updated?.contentType ? updated : undefined;
    }

    if (!oldResource) {
      return undefined;
    }

    // 读取过但失败的资源加载也会被放在缓存，避免执行期重复加载资源。
    if (!oldResource.contentType) {
      return undefined;
    }

    const shouldUpdate =
      u.url.startsWith("file:///") ||
      !oldResource.updatetime ||
      oldResource.updatetime <= Date.now() - RESOURCE_CACHE_TTL_MS;

    if (shouldUpdate) {
      const updated = await this.updateResource(uuid, u, type, oldResource);
      return updated?.contentType ? updated : undefined;
    }

    // TTL 命中：内容无需重新下载，但仍要登记当前脚本对该资源的引用。
    if (!oldResource.link[uuid]) {
      const updated = await this.resourceDAO.update(u.url, { link: { ...oldResource.link, [uuid]: true } });
      if (updated) {
        return updated;
      }
    }

    return oldResource;
  }

  public async getScriptResourceValue(script: Script): Promise<ScriptResource> {
    const resourceByType = await this.getScriptResourceValueByType(script);
    const { require, "require-css": require_css, resource } = resourceByType;
    const ret = {
      ...require,
      ...require_css,
      ...resource,
    };

    // 注意！ 如果它们包含相同名字的Resource，会根据次序而覆盖
    const recordKeyLens = [ret, require, require_css, resource].map((record) => Object.keys(record).length);
    if (recordKeyLens[0] !== recordKeyLens[1] + recordKeyLens[2] + recordKeyLens[3]) {
      this.logger.warn("One or more properties are merged in ResourceService.getScriptResourceValue");
    }

    return ret;
  }

  public async getScriptResourceValueByType(script: Script): Promise<ScriptResourceByType> {
    const [require, require_css, resource] = await this.getResourceByTypes(script, [
      "require",
      "require-css",
      "resource",
    ]);
    return {
      require,
      "require-css": require_css,
      resource,
    } as ScriptResourceByType;
  }

  public async getScriptDefinitionLibraries(
    uuid: string | undefined,
    definitionUrls: string[]
  ): Promise<ResourceDefinitionLibrary[]> {
    if (uuid !== undefined && !uuid.trim()) {
      throw new Error("script UUID must not be empty");
    }
    const libraries = new Map<string, Resource>();
    for (const definitionUrl of definitionUrls) {
      if (typeof definitionUrl !== "string" || !definitionUrl.trim()) {
        throw new Error("definition URL must not be empty");
      }

      const request = parseUrlSRI(definitionUrl);
      if (!request.url) {
        throw new Error("definition URL must not be empty");
      }
      const parsedUrl = new URL(request.url);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new Error(`unsupported definition URL protocol: ${parsedUrl.protocol}`);
      }
      request.url = parsedUrl.href;
      if (!libraries.has(request.url)) {
        if (uuid === undefined) {
          const resource = await this.createResourceByUrlFetch(request, "definition");
          if (!this.matchesResourceIntegrity(resource, request)) {
            throw new Error(`definition integrity check failed: ${request.originalUrl}`);
          }
          libraries.set(request.url, resource);
        } else {
          libraries.set(request.url, await this.getDefinitionResource(uuid, request));
        }
      } else {
        const resource = libraries.get(request.url);
        if (resource && !this.matchesResourceIntegrity(resource, request)) {
          throw new Error(`definition integrity check failed: ${request.originalUrl}`);
        }
      }
    }
    return [...libraries].map(([url, resource]) => ({ url, content: resource.content }));
  }

  private async getDefinitionResource(uuid: string, request: TUrlSRIInfo): Promise<Resource> {
    const cached = await stackAsyncTask("resource_lock", async () => {
      const oldResource = await this.definitionDAO.get(request.url);
      if (
        oldResource?.contentType &&
        oldResource.updatetime &&
        oldResource.updatetime > Date.now() - RESOURCE_CACHE_TTL_MS
      ) {
        if (!this.matchesResourceIntegrity(oldResource, request)) {
          throw new Error(`definition integrity check failed: ${request.originalUrl}`);
        }
        if (!oldResource.link[uuid]) {
          const updated = await this.definitionDAO.update(request.url, {
            link: { ...oldResource.link, [uuid]: true },
          });
          if (updated) return updated;
        }
        return oldResource;
      }
      return undefined;
    });
    if (cached) return cached;

    const fresh = await this.createResourceByUrlFetch(request, "definition");
    if (!this.matchesResourceIntegrity(fresh, request)) {
      throw new Error(`definition integrity check failed: ${request.originalUrl}`);
    }
    return stackAsyncTask("resource_lock", async () => {
      const oldResource = await this.definitionDAO.get(request.url);
      const resource = {
        ...fresh,
        link: { ...oldResource?.link, [uuid]: true },
      };
      await this.definitionDAO.save(resource);
      return resource;
    });
  }

  private matchesResourceIntegrity(resource: Resource, request: TUrlSRIInfo): boolean {
    if (!request.hash) return true;
    return Object.entries(request.hash).every(([key, expected]) => {
      if (isBase64(expected)) {
        return resource.hash.integrity?.[key as keyof NonNullable<ResourceHash["integrity"]>] === expected;
      }
      const actual = resource.hash[key as keyof ResourceHash];
      return typeof actual === "string" && actual.toLowerCase() === expected.toLowerCase();
    });
  }

  public getResourceByTypes(script: Script, types: ResourceType[]): Promise<Record<string, Resource>[]> {
    const promises = types.map(async (type) => {
      const ret: Record<string, Resource> = {};
      const metadataEntries = script.metadata[type];
      const uuid = script.uuid;
      if (metadataEntries) {
        if (type === "definition") {
          await Promise.all(
            metadataEntries.map(async (mdValue) => {
              const [library] = await this.getScriptDefinitionLibraries(uuid, [mdValue]);
              const resource = await this.definitionDAO.get(library.url);
              if (!resource) throw new Error(`definition resource not found: ${library.url}`);
              ret[mdValue] = resource;
            })
          );
          return ret;
        }
        await Promise.allSettled(
          metadataEntries.map(async (mdValue) => {
            /** 资源键名 */
            let resourceKey;
            /** 文件路径 */
            let resourcePath: string;
            if (type === "resource") {
              // @resource xxx https://...
              const declaration = parseResourceDeclaration(mdValue);
              if (!declaration) return;
              resourceKey = declaration.name;
              resourcePath = declaration.url;
            } else {
              // require / require-css 的话，使用 url 作为 resourceKey
              resourceKey = mdValue;
              resourcePath = mdValue;
            }
            if (resourcePath) {
              const u = parseUrlSRI(resourcePath);
              const oldResources = await this.getResourceModel(u);
              let freshResource: Resource | undefined = undefined;
              if (oldResources && !resourcePath.startsWith("file:///")) {
                // 读取过但失败的资源加载也会被放在缓存，避免再加载资源
                // 因此 getResource 时不会再加载资源，直接返回 undefined 表示没有资源
                if (!oldResources.contentType) {
                  freshResource = undefined;
                } else {
                  freshResource = oldResources;
                }
              } else {
                // 1) 如果是file://协议，则每次请求更新一下文件
                // 2) 缓存中无资源加载纪录，需要取得资源
                freshResource = await this.updateResource(uuid, u, type, oldResources);
                // 没有 oldResources 时，下载资源失败还是会生成一个空 Resource，避免重复尝试失败的下载
              }
              // 下载失败写入的空占位记录(contentType === "")仅用于缓存去重，不应作为有效资源返回给调用方(#1902)
              if (freshResource?.contentType) {
                ret[resourceKey] = freshResource;
              }
            }
          })
        );
      }
      return ret;
    });
    return Promise.all(promises);
  }

  // 只需要等待Promise返回，不理会返回值（失败也可以）
  updateResourceByTypes(script: Script, types: ResourceType[]): Promise<any> {
    const uuid = script.uuid;
    const metadata = script.metadata;
    const promises = types.map((type) => {
      const promises = metadata[type]?.map(async (value) => {
        if (type === "definition") {
          try {
            await this.getScriptDefinitionLibraries(uuid, [value]);
          } catch (error) {
            this.logger.error("fetch definition resource error", { uuid, url: value }, Logger.E(error));
          }
          return;
        }
        let url = "";
        if (type === "resource") {
          url = parseResourceDeclaration(value)?.url || "";
        } else {
          url = value;
        }
        if (url) {
          // 检查资源是否存在,如果不存在则重新加载
          // 如果有旧资源，而没有新资讯，则继续使用旧资源
          // 只需要等待Promise返回，不理会返回值（失败也可以）
          const u = parseUrlSRI(url);
          const oldResources = await this.getResourceModel(u);
          // 非空值 url 且 url 不是本地档案 -> 检查最后更新时间 (空资源除外)
          if (u.url && !u.url.startsWith("file:///") && oldResources?.contentType) {
            const updateTime = oldResources.updatetime;
            // 资源最后更新是24小时内则不更新
            // 这里是假设 resources 都是 static. 使用者应该加 ?d=xxxx 之类的方式提示SC要更新资源
            if (updateTime && updateTime > Date.now() - RESOURCE_CACHE_TTL_MS) {
              // TTL 命中：内容无需重新下载，但仍要登记当前脚本对该资源的引用，
              // 否则多个脚本复用同一 URL 时，删除其中一个脚本会把仍被其它脚本使用的资源一并删除。
              // 只更新 link 字段：oldResources 可能因 SRI 校验失败被改写过 content，不能整份写回。
              if (!oldResources.link[uuid]) {
                await this.resourceDAO.update(u.url, {
                  link: { ...oldResources.link, [uuid]: true },
                });
              }
              return;
            }
          }
          // 旧资源或没有资源记录或本地档案，尝试更新
          await this.updateResource(uuid, u, type, oldResources);
        }
      });
      if (promises?.length) return Promise.allSettled(promises);
    });
    return Promise.all(promises);
  }

  async updateResource(uuid: string, u: TUrlSRIInfo, type: RuntimeResourceType, oldResources: Resource | undefined) {
    let result: Resource;
    let resource: Resource | undefined;
    try {
      resource = await this.createResourceByUrlFetch(u, type);
    } catch (e) {
      this.logger.error("fetch resource error", { url: u.url }, Logger.E(e));
    }
    try {
      if (resource) {
        if (!oldResources || !oldResources.contentType) {
          // 资源不存在,保存
          resource.link = { [uuid]: true };
          result = resource;
          await this.resourceDAO.save(result).catch(console.warn);
          this.logger.info("reload new resource success", { url: u.url });
        } else {
          result = {
            ...oldResources,
            base64: resource.base64,
            content: resource.content,
            contentType: resource.contentType,
            hash: resource.hash,
            updatetime: resource.updatetime,
            link: { ...oldResources.link, [uuid]: true },
          };
          await this.resourceDAO.save(result).catch(console.warn);
          this.logger.info("reload resource success", { url: u.url });
        }
        return result;
      } else {
        // 如果有旧资源，则使用旧资源
        if (oldResources) return oldResources;
        // 资源错误时（且没有旧资源）保存一个空纪录以防止再度尝试加载
        // this.resourceDAO.save 自身出错的话忽略
        const now = Date.now();
        result = {
          url: u.url,
          content: "",
          contentType: "",
          hash: {
            md5: "",
            sha1: "",
            sha256: "",
            sha384: "",
            sha512: "",
          },
          base64: "",
          link: { [uuid]: true },
          type,
          createtime: now,
          updatetime: now,
        };
        await this.resourceDAO.save(result).catch(console.warn);
        return result; // 下载失败还是回传一下 result
      }
    } catch (e) {
      this.logger.error("Unexpected error in updateResource", { url: u.url }, Logger.E(e));
    }
  }

  async getResourceModel(u: TUrlSRIInfo) {
    const resource = await this.resourceDAO.get(u.url);
    if (resource) {
      // 校验hash
      const hash = u.hash;
      if (hash) {
        let flag = true;
        for (const key of Object.keys(hash)) {
          if (isBase64(hash[key])) {
            // 对比base64编码的hash
            const integrity = resource.hash.integrity as Partial<Record<string, string>>;
            if (integrity && integrity[key] !== hash[key]) {
              flag = false;
              break;
            }
          } else {
            // 对比普通的hash
            if (key in resource.hash) {
              if (resource.hash[key as keyof ResourceHash] !== hash[key].toLowerCase()) {
                flag = false;
                break;
              }
            }
          }
        }
        if (!flag) {
          resource.content = `console.warn("ScriptCat: couldn't load resource from URL ${u.originalUrl} due to a SRI error ");`;
        }
      }
      return resource;
    }
    return undefined;
  }

  calculateHash(blob: Blob): Promise<ResourceHash> {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.readAsArrayBuffer(blob);
      reader.onloadend = function () {
        if (!reader.result) {
          resolve({
            md5: "",
            sha1: "",
            sha256: "",
            sha384: "",
            sha512: "",
          });
        } else {
          resolve(calculateHashFromArrayBuffer(<ArrayBuffer>reader.result));
        }
      };
    });
  }

  async createResourceByUrlFetch(u: TUrlSRIInfo, type: ResourceType): Promise<Resource> {
    const url = u.url; // 无 URI Integrity Hash

    // 随机抖动：分散对同一 server 的请求启动时间，降低被限速的概率
    await sleep(randNum(FETCH_JITTER_MIN_MS, FETCH_JITTER_MAX_MS));

    // 等待并发槽位（滑动窗口入口）
    await concurrentFetchSlots.acquire();

    // releaseSlotOnce 保证槽位只归还一次，无论经由 timeout 路径还是正常完成路径
    let slotReleased = false;
    const releaseSlotOnce = () => {
      if (!slotReleased) {
        slotReleased = true;
        concurrentFetchSlots.release();
      }
    };

    // 滑动窗口语义：
    //   - fetch 超时 (timeouted=true)  → 提前归还槽位，下一个请求可以启动
    //   - fetch 完成/失败 (settled=true)  → 归还槽位（若 timeout 已归还则为 no-op）
    // 原 fetch 在超时后仍继续运行，响应到达时照常处理（不会被取消）
    const { result, err } = await withTimeoutNotify(
      fetch(url),
      FETCH_SLOT_SLIDE_TIMEOUT_MS,
      ({ settled, timeouted }) => {
        if (timeouted || settled) {
          releaseSlotOnce();
        }
      }
    );

    if (err) {
      throw new Error(`resource fetch failed: ${err.message || err}`);
    }

    const resp = result! as Response;

    if (resp.status !== 200) {
      throw new Error(`resource response status not 200: ${resp.status}`);
    }
    const data = await resp.blob();
    const now = Date.now();
    const [hash, uint8Array, base64] = await Promise.all([
      this.calculateHash(data),
      blobToUint8Array(data),
      blobToBase64(data),
    ]);
    const contentType = resp.headers.get("content-type");
    const resource: Resource = {
      url: u.url,
      content: "",
      contentType: (contentType || "application/octet-stream").split(";")[0], // 保证下载成功时必定有 contentType
      hash: hash,
      base64: "",
      link: {},
      type,
      createtime: now,
      updatetime: now,
    };
    if (isText(uint8Array)) {
      if (type === "require" || type === "require-css" || type === "definition") {
        resource.content = await readRawContent(data, contentType);
      } else {
        resource.content = await data.text(); // @resource 应该要保留原汁原味
      }
    } else if (type === "definition") {
      throw new Error(`definition resource is not text: ${url}`);
    }
    resource.base64 = base64 || "";
    return resource;
  }

  async deleteResource(url: string) {
    // 删除缓存
    const res = await this.resourceDAO.get(url);
    if (!res) {
      throw new Error("resource not found");
    }
    return this.resourceDAO.delete(url);
  }

  async importResource(uuid: string, data: ResourceBackup, type: ResourceType) {
    // 导入资源：文本资源用 source，二进制资源(如图片/字体)只有 base64(dataURI)
    if (!data.source && !data.base64) {
      return undefined;
    }
    const now = Date.now();
    const ts = data.meta.ts || 0;
    const dao = type === "definition" ? this.definitionDAO : this.resourceDAO;
    const existing = await dao.get(data.meta.url);
    // 下载失败的空占位记录不是有效资源，须用备份内容替换并保留关联。
    let res = existing?.contentType ? existing : undefined;
    if (!res) {
      // 新增资源(或替换下载失败的空记录，保留其已有的脚本关联)
      const blob = data.source ? new Blob([data.source]) : base64ToBlob(data.base64);
      const [hash, base64] = await Promise.all([this.calculateHash(blob), blobToBase64(blob)]);
      res = {
        url: data.meta.url,
        content: data.source || "",
        contentType: data.meta.mimetype || "",
        hash,
        base64,
        link: { ...existing?.link },
        type,
        createtime: ts ? Math.min(ts, now) : now,
        updatetime: ts ? Math.min(ts, now) : now,
      };
    } else {
      res.updatetime = now;
    }
    res.link[uuid] = true;
    // 用 save(=_save，无则创建) 而非 update(键不存在时返回 false 不落库)——否则备份中的新资源永不入库(#1150)
    return await dao.save(res);
  }

  async getScriptResourcePage(script: Script, offset = 0, limit = RESOURCE_LIST_PAGE_SIZE): Promise<ResourceListPage> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("resource list offset must be a non-negative integer");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > RESOURCE_LIST_PAGE_SIZE) {
      throw new Error(`resource list limit must be between 1 and ${RESOURCE_LIST_PAGE_SIZE}`);
    }

    const resources = await this.getScriptResourceValue(script);
    const entries = Object.entries(resources).filter(
      (entry): entry is [string, Resource & { type: Exclude<ResourceType, "definition"> }] =>
        entry[1].type !== "definition"
    );
    const items = entries.slice(offset, offset + limit).map(([key, resource]) => ({
      key,
      url: resource.url,
      type: resource.type,
      contentType: resource.contentType,
      byteSize: getResourceByteSize(resource),
    }));
    const nextOffset = offset + items.length < entries.length ? offset + items.length : undefined;
    return { items, offset, limit, total: entries.length, nextOffset };
  }

  async getResourceChunk(params: ResourceChunkRequest): Promise<ResourceChunk> {
    const { uuid, url, offset, length } = params;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("resource chunk offset must be a non-negative integer");
    }
    if (!Number.isSafeInteger(length) || length < 1 || length > RESOURCE_CHUNK_BYTES) {
      throw new Error(`resource chunk length must be between 1 and ${RESOURCE_CHUNK_BYTES}`);
    }

    const resource = await this.resourceDAO.get(url);
    if (!resource || !resource.link[uuid] || resource.type === "definition") {
      throw new Error("resource not found");
    }

    if (resource.base64) {
      const total = getResourceByteSize(resource);
      const chunkLength = Math.min(length, Math.max(0, total - offset));
      if (chunkLength === 0) {
        return { url, offset, length: 0, total, base64: "" };
      }

      const comma = resource.base64.indexOf(",");
      const prefixLength = comma === -1 ? 0 : comma + 1;
      const alignedOffset = Math.floor(offset / 3) * 3;
      const encodedStart = prefixLength + (alignedOffset / 3) * 4;
      const encodedEnd = Math.min(prefixLength + Math.ceil((offset + chunkLength) / 3) * 4, resource.base64.length);
      const bytes = atob(resource.base64.slice(encodedStart, encodedEnd));
      return {
        url,
        offset,
        length: chunkLength,
        total,
        base64: btoa(bytes.slice(offset - alignedOffset, offset - alignedOffset + chunkLength)),
      };
    }

    const source = new Blob([resource.content], { type: resource.contentType });
    const total = source.size;
    const chunk = source.slice(offset, Math.min(offset + length, total), resource.contentType);
    const dataUri = await blobToBase64(chunk);
    const comma = dataUri.indexOf(",");
    return {
      url,
      offset,
      length: chunk.size,
      total,
      base64: comma === -1 ? dataUri : dataUri.slice(comma + 1),
    };
  }

  requestGetScriptResources(params: { script: Script; offset?: number; limit?: number }): Promise<ResourceListPage> {
    return this.getScriptResourcePage(params.script, params.offset, params.limit);
  }

  requestGetScriptDefinitionLibraries(params: {
    uuid?: string;
    definitions: string[];
  }): Promise<ResourceDefinitionLibrary[]> {
    return this.getScriptDefinitionLibraries(params.uuid, params.definitions);
  }

  init() {
    this.group.on("getScriptResources", this.requestGetScriptResources.bind(this));
    this.group.on("getScriptDefinitionLibraries", this.requestGetScriptDefinitionLibraries.bind(this));
    this.group.on("getResourceChunk", this.getResourceChunk.bind(this));
    this.group.on("deleteResource", this.deleteResource.bind(this));

    // 删除相关资源
    this.mq.subscribe<TDeleteScript[]>("deleteScripts", (data) => {
      // 使用事务当锁，避免并发删除导致数据不一致
      stackAsyncTask<boolean>("resource_lock", async () => {
        for (const { uuid } of data) {
          for (const dao of [this.resourceDAO, this.definitionDAO]) {
            const resources = await dao.find((key, value) => value.link[uuid]);
            for (const res of resources) {
              delete res.link[uuid];
            }
            await Promise.all(
              resources.map((res) =>
                Object.keys(res.link).length > 0 ? dao.update(res.url, res) : dao.delete(res.url)
              )
            );
          }
        }
        return true;
      });
    });
  }
}
