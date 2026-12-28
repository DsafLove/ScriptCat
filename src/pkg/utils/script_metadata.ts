import type { SCMetadata } from "@App/app/repo/metadata";

const HEADER_BLOCK = /\/\/[ \t]*==User(Script|Subscribe)==([\s\S]+?)\/\/[ \t]*==\/User\1==/m;
const META_LINE = /\/\/[ \t]*@(\S+)[ \t]*(.*)$/gm;
const HEADER_OPEN = /^\/\/[ \t]*==User(?:Script|Subscribe)==/;

export interface MetadataLine {
  /** 小写归一后的指令名，与 parseMetadata 的取键一致 */
  tag: string;
  /** 作者的原始写法，仅供呈现 */
  name: string;
  value: string;
  /** 1 起算的全文行号 */
  line: number;
}

/**
 * 带位置的元数据解析：与 parseMetadata 共用 HEADER_BLOCK / META_LINE，
 * 保证诊断看到的指令集合与运行时实际解析出的完全一致（否则会对着一条运行时根本没读到的行报警）。
 * parseMetadata 按指令名聚合取值、丢弃位置，这里逐条保留顺序与行号。
 */
export function parseMetadataLines(code: string): MetadataLine[] {
  const block = HEADER_BLOCK.exec(code);
  if (!block) return [];
  const headerContent = block[2];
  const open = HEADER_OPEN.exec(block[0]);
  if (!open) return [];
  const headerStart = block.index + open[0].length;

  const lines: MetadataLine[] = [];
  let scanned = 0;
  let line = 1;
  let m: RegExpExecArray | null;
  META_LINE.lastIndex = 0;
  while ((m = META_LINE.exec(headerContent)) !== null) {
    const absolute = headerStart + m.index;
    for (let i = scanned; i < absolute; i++) {
      if (code.charCodeAt(i) === 10) line += 1;
    }
    scanned = absolute;
    lines.push({ tag: m[1].toLowerCase(), name: m[1], value: m[2]?.trim() ?? "", line });
  }
  return lines;
}

export function parseMetadata(code: string): SCMetadata | null {
  let isSubscribe = false;
  let headerContent: string;
  let m: RegExpExecArray | null;
  if ((m = HEADER_BLOCK.exec(code))) {
    isSubscribe = m[1] === "Subscribe";
    headerContent = m[2];
  } else {
    return null;
  }
  const metadata: SCMetadata = {};
  META_LINE.lastIndex = 0;
  while ((m = META_LINE.exec(headerContent)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2]?.trim() ?? "";
    const values = metadata[key] || (metadata[key] = []);
    values.push(val);
  }
  if (!metadata.name || Object.keys(metadata).length < 3) return null;
  if (!metadata.namespace) metadata.namespace = [""];
  if (isSubscribe) metadata.usersubscribe = [];
  return metadata;
}
