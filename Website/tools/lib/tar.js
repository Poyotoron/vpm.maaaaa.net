// ストリーミング方式の tar リーダー（USTAR / PAX / GNU の長い名前に対応）。
// DOM に依存しないため、ブラウザと Node の両方から読み込める。

const BLOCK = 512;
// PAX や GNU の長い名前ヘッダーとして受け付けるデータの上限
const MAX_META_SIZE = 1024 * 1024;
// 読み取り時に最初に確保する領域の上限。これより大きいエントリは届いた分に合わせて広げる
const INITIAL_READ_BUFFER = 1024 * 1024;

export class TarError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "TarError";
    this.code = code;
  }
}

const utf8 = new TextDecoder("utf-8");

function toBytes(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw new TypeError("Uint8Array のチャンクが必要です");
}

// ReadableStream を非同期イテラブルとして読む（非同期反復に未対応のブラウザ向け）
export async function* iterateStream(stream) {
  const reader = stream.getReader();
  let done = false;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        done = true;
        return;
      }
      yield result.value;
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// gzip を展開する。破損した gzip は TarError("gzip") にする
async function* gunzip(chunks) {
  if (typeof DecompressionStream !== "function") {
    throw new TarError("unsupported", "このブラウザは gzip の展開（DecompressionStream）に対応していません。最新のブラウザで開いてください。");
  }
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  let sourceError = null;

  // 入力を書き込む処理は読み取りと並行して進める
  const pump = (async () => {
    const it = chunks[Symbol.asyncIterator]();
    try {
      for (;;) {
        let result;
        try {
          result = await it.next();
        } catch (e) {
          sourceError = e;
          await writer.abort(e).catch(() => {});
          return;
        }
        if (result.done) break;
        await writer.write(result.value);
      }
      await writer.close();
    } catch {
      // 書き込み側の失敗は読み取り側のエラーとして受け取る
      await it.return?.().catch(() => {});
    }
  })();

  let finished = false;
  try {
    for (;;) {
      let result;
      try {
        result = await reader.read();
      } catch (e) {
        if (sourceError) throw sourceError;
        throw new TarError("gzip", "gzip の展開に失敗しました。ファイルが壊れているか、途中で切れている可能性があります。", { cause: e });
      }
      if (result.done) break;
      yield result.value;
    }
    finished = true;
    await pump;
    if (sourceError) throw sourceError;
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
  }
}

function isGzip(head) {
  return head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
}

function isUstar(head) {
  if (head.length < 262) return false;
  // "ustar" は POSIX（"ustar\0"）と GNU（"ustar "）の両方に共通する
  return head[257] === 0x75 && head[258] === 0x73 && head[259] === 0x74 && head[260] === 0x61 && head[261] === 0x72;
}

// 先頭のマジックバイトで gzip か無圧縮 tar かを判別し、tar のバイト列を返す。
// info を渡すと、判別結果を info.gzip に書き込む
export async function* decompressArchive(source, info = {}) {
  const it = source[Symbol.asyncIterator]();
  let finished = false;
  const head = [];
  let headLength = 0;
  try {
    while (headLength < BLOCK) {
      const result = await it.next();
      if (result.done) {
        finished = true;
        break;
      }
      const chunk = toBytes(result.value);
      if (chunk.length === 0) continue;
      head.push(chunk);
      headLength += chunk.length;
    }
    const first = concat(head, Math.min(headLength, BLOCK));

    async function* rest() {
      for (const chunk of head) yield chunk;
      while (!finished) {
        const result = await it.next();
        if (result.done) {
          finished = true;
          return;
        }
        yield toBytes(result.value);
      }
    }

    info.gzip = isGzip(first);
    if (info.gzip) {
      yield* gunzip(rest());
    } else if (isUstar(first)) {
      yield* rest();
    } else {
      throw new TarError("not-archive", "UnityPackage（gzip 圧縮された tar）または tar 形式のファイルではありません。");
    }
  } finally {
    if (!finished) await it.return?.();
  }
}

function concat(chunks, length) {
  const out = new Uint8Array(length);
  let pos = 0;
  for (const chunk of chunks) {
    if (pos >= length) break;
    const part = chunk.subarray(0, length - pos);
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

// 非同期イテラブルから必要なバイト数だけ取り出す読み取り器
class ChunkReader {
  constructor(iterable) {
    this.it = iterable[Symbol.asyncIterator]();
    this.chunks = [];
    this.offset = 0;
    this.available = 0;
    this.done = false;
  }

  async fill(n) {
    while (this.available < n && !this.done) {
      const result = await this.it.next();
      if (result.done) {
        this.done = true;
        break;
      }
      const chunk = toBytes(result.value);
      if (chunk.length === 0) continue;
      this.chunks.push(chunk);
      this.available += chunk.length;
    }
    return this.available >= n;
  }

  // 最大 n バイトを読む。末尾に達した場合は n より短くなる。
  // チャンクを届いた順に出力先へ写すため、エントリ全体を二重に保持しない。
  // 大きなサイズは、ヘッダーの宣言だけで巨大な領域を確保しないよう、届いた分に合わせて広げる
  async read(n) {
    let out = new Uint8Array(Math.min(n, INITIAL_READ_BUFFER));
    let pos = 0;
    while (pos < n) {
      if (this.available === 0 && !(await this.fill(1))) break;
      const chunk = this.chunks[0];
      const take = Math.min(n - pos, chunk.length - this.offset);
      if (pos + take > out.length) {
        let size = out.length;
        while (size < pos + take) size *= 2;
        const grown = new Uint8Array(Math.min(size, n));
        grown.set(out.subarray(0, pos));
        out = grown;
      }
      out.set(chunk.subarray(this.offset, this.offset + take), pos);
      pos += take;
      this.consume(take);
    }
    return pos < out.length ? out.subarray(0, pos) : out;
  }

  // 残りをすべて読み捨てる。gzip の末尾（CRC とサイズ）の検証を最後まで行わせるために使う
  async drain() {
    while (await this.fill(1)) {
      this.chunks = [];
      this.offset = 0;
      this.available = 0;
    }
  }

  // n バイトを読み飛ばし、実際に読み飛ばせたバイト数を返す
  async skip(n) {
    let remaining = n;
    while (remaining > 0) {
      if (this.available === 0 && !(await this.fill(1))) break;
      const chunk = this.chunks[0];
      const take = Math.min(remaining, chunk.length - this.offset);
      remaining -= take;
      this.consume(take);
    }
    return n - remaining;
  }

  consume(n) {
    this.offset += n;
    this.available -= n;
    if (this.offset === this.chunks[0].length) {
      this.chunks.shift();
      this.offset = 0;
    }
  }

  async close() {
    if (!this.done) {
      this.done = true;
      await this.it.return?.();
    }
  }
}

function readString(block, start, length) {
  let end = start;
  const limit = start + length;
  while (end < limit && block[end] !== 0) end++;
  return utf8.decode(block.subarray(start, end));
}

// 数値欄を読む。8 進数表記と、最上位ビットが立った base-256 表記に対応する
function readNumber(block, start, length) {
  if (block[start] & 0x80) {
    if (block[start] & 0x40) throw new TarError("header", "tar ヘッダーに負の数値が含まれています。");
    let value = block[start] & 0x3f;
    for (let i = start + 1; i < start + length; i++) {
      value = value * 256 + block[i];
    }
    if (!Number.isSafeInteger(value)) throw new TarError("header", "tar ヘッダーの数値が大きすぎます。");
    return value;
  }
  const text = readString(block, start, length).replace(/[ \0]+$/, "").replace(/^ +/, "");
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new TarError("header", "tar ヘッダーの数値欄が不正です。");
  return parseInt(text, 8);
}

function verifyChecksum(block) {
  let stored;
  try {
    stored = readNumber(block, 148, 8);
  } catch {
    // チェックサム欄が数値として読めない場合も不一致として扱う
    return false;
  }
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    // チェックサム欄そのものは空白文字として計算する
    const byte = i >= 148 && i < 156 ? 0x20 : block[i];
    unsigned += byte;
    signed += byte >= 0x80 ? byte - 0x100 : byte;
  }
  return stored === unsigned || stored === signed;
}

function isZeroBlock(block) {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function isPosixUstar(block) {
  // "ustar\0" のときだけ prefix 欄を持つ（GNU 形式は同じ位置に別の情報を持つ）
  return isUstar(block) && block[262] === 0;
}

// PAX 拡張ヘッダーのレコード（"長さ キー=値\n"）を解釈する
function parsePax(data) {
  const records = new Map();
  let pos = 0;
  while (pos < data.length) {
    let space = pos;
    while (space < data.length && data[space] !== 0x20) space++;
    const lengthText = utf8.decode(data.subarray(pos, space));
    if (!/^[0-9]+$/.test(lengthText)) break;
    const length = parseInt(lengthText, 10);
    if (length <= 0 || pos + length > data.length) {
      throw new TarError("header", "PAX 拡張ヘッダーが不正です。");
    }
    const record = utf8.decode(data.subarray(space + 1, pos + length - 1));
    const eq = record.indexOf("=");
    if (eq > 0) records.set(record.slice(0, eq), record.slice(eq + 1));
    pos += length;
  }
  return records;
}

async function readExact(reader, size) {
  const data = await reader.read(size);
  if (data.length < size) throw truncated();
  return data;
}

async function skipPadding(reader, size) {
  const padding = (BLOCK - (size % BLOCK)) % BLOCK;
  if (padding > 0 && (await reader.skip(padding)) < padding) throw truncated();
}

function truncated() {
  return new TarError("truncated", "アーカイブが途中で切れています。ファイルのダウンロードが完了しているか確認してください。");
}

// 無圧縮 tar のバイト列からエントリを順に返す。
// type は "file"、"directory"、それ以外の種別は "other"（data を持たない）。
// wantData(name) が false を返したファイルは、データを確保せずに読み飛ばす（data は null）。
// drainOnEnd（真偽値、または真偽値を返す関数）が真なら、終端の後も入力を最後まで読む。
export async function* readTarEntries(source, { wantData, drainOnEnd = false } = {}) {
  const reader = new ChunkReader(source);
  let zeroBlocks = 0;
  let paxPath = null;
  let paxSize = null;
  let gnuLongName = null;

  try {
    for (;;) {
      const block = await reader.read(BLOCK);
      if (block.length === 0) return;
      if (block.length < BLOCK) throw truncated();

      if (isZeroBlock(block)) {
        zeroBlocks++;
        if (zeroBlocks >= 2) {
          // gzip の場合は、末尾の破損を見逃さないよう入力を最後まで読む
          const drain = typeof drainOnEnd === "function" ? drainOnEnd() : drainOnEnd;
          if (drain) await reader.drain();
          return;
        }
        continue;
      }
      zeroBlocks = 0;

      if (!verifyChecksum(block)) {
        throw new TarError("checksum", "tar ヘッダーのチェックサムが一致しません。ファイルが壊れているか、UnityPackage ではない可能性があります。");
      }

      const typeflag = String.fromCharCode(block[156]);
      let size = readNumber(block, 124, 12);

      // 拡張ヘッダーは次のエントリに適用する
      if (typeflag === "x" || typeflag === "g" || typeflag === "L" || typeflag === "K") {
        if (size > MAX_META_SIZE) throw new TarError("header", "拡張ヘッダーが大きすぎます。");
        const data = await readExact(reader, size);
        await skipPadding(reader, size);
        if (typeflag === "x") {
          const records = parsePax(data);
          if (records.has("path")) paxPath = records.get("path");
          if (records.has("size")) {
            const value = records.get("size");
            if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) {
              throw new TarError("header", "PAX 拡張ヘッダーの size が不正です。");
            }
            paxSize = Number(value);
          }
        } else if (typeflag === "L") {
          let end = data.indexOf(0);
          if (end < 0) end = data.length;
          gnuLongName = utf8.decode(data.subarray(0, end));
        }
        continue;
      }

      let name;
      if (paxPath !== null) {
        name = paxPath;
      } else if (gnuLongName !== null) {
        name = gnuLongName;
      } else {
        name = readString(block, 0, 100);
        if (isPosixUstar(block)) {
          const prefix = readString(block, 345, 155);
          if (prefix) name = prefix + "/" + name;
        }
      }
      if (paxSize !== null) size = paxSize;
      const mtime = readNumber(block, 136, 12);
      paxPath = null;
      paxSize = null;
      gnuLongName = null;

      if (typeflag === "0" || typeflag === "\0") {
        let data = null;
        if (!wantData || wantData(name)) {
          data = await readExact(reader, size);
        } else if ((await reader.skip(size)) < size) {
          throw truncated();
        }
        await skipPadding(reader, size);
        yield { type: "file", name, size, mtime, data };
      } else {
        if ((await reader.skip(size)) < size) throw truncated();
        await skipPadding(reader, size);
        if (typeflag === "5") {
          yield { type: "directory", name, size: 0, mtime };
        } else {
          yield { type: "other", typeflag, name, size, mtime };
        }
      }
    }
  } finally {
    await reader.close();
  }
}

// gzip または無圧縮の tar を判別し、エントリを順に返す。
// 無圧縮の tar は終端で読み取りを止め、gzip は末尾の検証のため最後まで読む
export function readArchive(source, options = {}) {
  const info = { gzip: false };
  return readTarEntries(decompressArchive(source, info), { ...options, drainOnEnd: () => info.gzip });
}
