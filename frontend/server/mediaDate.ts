import fs from 'node:fs';

const MP4_EPOCH_OFFSET_MS = Date.UTC(1904, 0, 1, 0, 0, 0);

function parseExifDateTimeString(raw: string): string | null {
  const clean = raw.replace(/\0/g, '').trim();
  const match = /^(\d{4})[:-](\d{2})[:-](\d{2})(?:[T\s](\d{2}):(\d{2}):(\d{2}))?/.exec(clean);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) return null;
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

function parseIsoOrXmlDate(raw: string): string | null {
  const clean = raw.replace(/\0/g, '').trim();
  const exifTry = parseExifDateTimeString(clean);
  if (exifTry) return exifTry;
  const parsed = Date.parse(clean);
  if (!Number.isFinite(parsed)) return null;
  const yr = new Date(parsed).getUTCFullYear();
  if (yr < 1970 || yr > 2100) return null;
  return new Date(parsed).toISOString();
}

function extractXmpDate(text: string): string | null {
  const patterns = [
    /exif:DateTimeOriginal=["']([^"']+)["']/i,
    /<exif:DateTimeOriginal>([^<]+)<\/exif:DateTimeOriginal>/i,
    /xmp:CreateDate=["']([^"']+)["']/i,
    /<xmp:CreateDate>([^<]+)<\/xmp:CreateDate>/i,
    /photoshop:DateCreated=["']([^"']+)["']/i,
    /<photoshop:DateCreated>([^<]+)<\/photoshop:DateCreated>/i,
    /tiff:DateTime=["']([^"']+)["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) {
      const iso = parseIsoOrXmlDate(m[1]);
      if (iso) return iso;
    }
  }
  return null;
}

export function parseTiffExifDate(tiffBuf: Buffer): string | null {
  if (tiffBuf.length < 8) return null;
  const endian = tiffBuf.subarray(0, 2).toString('ascii');
  const le = endian === 'II';
  const be = endian === 'MM';
  if (!le && !be) return null;

  const u16 = (off: number) => (off + 2 <= tiffBuf.length ? (le ? tiffBuf.readUInt16LE(off) : tiffBuf.readUInt16BE(off)) : 0);
  const u32 = (off: number) => (off + 4 <= tiffBuf.length ? (le ? tiffBuf.readUInt32LE(off) : tiffBuf.readUInt32BE(off)) : 0);

  if (u16(2) !== 42) return null;
  const ifd0Offset = u32(4);

  const readIfdTags = (ifdOffset: number): Map<number, string | number> => {
    const out = new Map<number, string | number>();
    if (ifdOffset <= 0 || ifdOffset + 2 > tiffBuf.length) return out;
    const count = Math.min(256, u16(ifdOffset));
    for (let i = 0; i < count; i++) {
      const entryOff = ifdOffset + 2 + i * 12;
      if (entryOff + 12 > tiffBuf.length) break;
      const tag = u16(entryOff);
      const type = u16(entryOff + 2);
      const numValues = u32(entryOff + 4);

      if (type === 2 && numValues > 0 && numValues < 128) {
        // ASCII string
        const dataOffset = numValues <= 4 ? entryOff + 8 : u32(entryOff + 8);
        if (dataOffset >= 0 && dataOffset + numValues <= tiffBuf.length) {
          out.set(tag, tiffBuf.subarray(dataOffset, dataOffset + numValues).toString('ascii'));
        }
      } else if (type === 4 && numValues === 1) {
        out.set(tag, u32(entryOff + 8));
      }
    }
    return out;
  };

  const ifd0 = readIfdTags(ifd0Offset);
  const exifIfdPtr = ifd0.get(0x8769);
  if (typeof exifIfdPtr === 'number' && exifIfdPtr > 0) {
    const exifIfd = readIfdTags(exifIfdPtr);
    for (const tagId of [0x9003, 0x9004]) {
      const val = exifIfd.get(tagId);
      if (typeof val === 'string') {
        const parsed = parseExifDateTimeString(val);
        if (parsed) return parsed;
      }
    }
  }

  const dtVal = ifd0.get(0x0132);
  if (typeof dtVal === 'string') {
    const parsed = parseExifDateTimeString(dtVal);
    if (parsed) return parsed;
  }

  return null;
}

function extractJpegDate(buf: Buffer): string | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2) break;
    const segStart = offset + 4;
    const segEnd = Math.min(buf.length, offset + 2 + segLen);

    if (marker === 0xe1 && segEnd > segStart + 6) {
      if (buf.subarray(segStart, segStart + 6).toString('ascii') === 'Exif\0\0') {
        const exifDate = parseTiffExifDate(buf.subarray(segStart + 6, segEnd));
        if (exifDate) return exifDate;
      } else if (buf.subarray(segStart, Math.min(segEnd, segStart + 29)).toString('ascii').includes('ns.adobe.com/xap/')) {
        const xmpText = buf.subarray(segStart, segEnd).toString('utf8');
        const xmpDate = extractXmpDate(xmpText);
        if (xmpDate) return xmpDate;
      }
    }
    offset += 2 + segLen;
  }
  return null;
}

function extractPngDate(buf: Buffer): string | null {
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    return null;
  }
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = Math.min(buf.length, dataStart + chunkLen);

    if (chunkType === 'eXIf' && dataEnd > dataStart + 8) {
      const exifDate = parseTiffExifDate(buf.subarray(dataStart, dataEnd));
      if (exifDate) return exifDate;
    } else if (chunkType === 'tEXt' || chunkType === 'iTXt') {
      const chunkText = buf.subarray(dataStart, dataEnd).toString('utf8');
      const nullIdx = chunkText.indexOf('\0');
      if (nullIdx !== -1) {
        const key = chunkText.slice(0, nullIdx).toLowerCase();
        const val = chunkText.slice(nullIdx + 1);
        if (key === 'creation time' || key === 'date:create' || key === 'exif:datetimeoriginal') {
          const parsed = parseIsoOrXmlDate(val);
          if (parsed) return parsed;
        }
        if (key.includes('xmp')) {
          const parsed = extractXmpDate(val);
          if (parsed) return parsed;
        }
      }
    } else if (chunkType === 'IDAT' || chunkType === 'IEND') {
      break;
    }
    offset += 12 + chunkLen;
  }
  return null;
}

function extractWebpDate(buf: Buffer): string | null {
  if (
    buf.length < 20 ||
    buf.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    buf.subarray(8, 12).toString('ascii') !== 'WEBP'
  ) {
    return null;
  }
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourCc = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(buf.length, dataStart + chunkSize);
    if (fourCc === 'EXIF' && dataEnd > dataStart + 8) {
      const payload =
        buf.subarray(dataStart, dataStart + 6).toString('ascii') === 'Exif\0\0'
          ? buf.subarray(dataStart + 6, dataEnd)
          : buf.subarray(dataStart, dataEnd);
      const exifDate = parseTiffExifDate(payload);
      if (exifDate) return exifDate;
    } else if (fourCc === 'XMP ') {
      const xmpDate = extractXmpDate(buf.subarray(dataStart, dataEnd).toString('utf8'));
      if (xmpDate) return xmpDate;
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return null;
}

function parseMvhdCreationTime(moovData: Buffer): string | null {
  let pos = 0;
  while (pos + 8 <= moovData.length) {
    const size = moovData.readUInt32BE(pos);
    const type = moovData.subarray(pos + 4, pos + 8).toString('ascii');
    if (size < 8) break;
    if (type === 'mvhd') {
      const bodyStart = pos + 8;
      if (bodyStart + 12 > moovData.length) return null;
      const version = moovData[bodyStart];
      let secondsSince1904 = 0;
      if (version === 0 && bodyStart + 8 <= moovData.length) {
        secondsSince1904 = moovData.readUInt32BE(bodyStart + 4);
      } else if (version === 1 && bodyStart + 12 <= moovData.length) {
        const hi = moovData.readUInt32BE(bodyStart + 4);
        const lo = moovData.readUInt32BE(bodyStart + 8);
        secondsSince1904 = hi * 0x100000000 + lo;
      }
      if (secondsSince1904 > 0) {
        const ms = MP4_EPOCH_OFFSET_MS + secondsSince1904 * 1000;
        const yr = new Date(ms).getUTCFullYear();
        if (yr >= 1970 && yr <= 2100) {
          return new Date(ms).toISOString();
        }
      }
      return null;
    }
    pos += size;
  }
  return null;
}

function extractMp4CreationDate(filePath: string, fileSize: number): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(16);
    let offset = 0;
    let boxesVisited = 0;
    while (offset + 8 <= fileSize && boxesVisited < 64) {
      boxesVisited++;
      const read = fs.readSync(fd, hdr, 0, 16, offset);
      if (read < 8) break;
      const size32 = hdr.readUInt32BE(0);
      const type = hdr.subarray(4, 8).toString('ascii');
      let boxSize = size32;
      let headerSize = 8;
      if (size32 === 1) {
        if (read < 16) break;
        const hi = hdr.readUInt32BE(8);
        const lo = hdr.readUInt32BE(12);
        boxSize = hi * 0x100000000 + lo;
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = fileSize - offset;
      }
      if (!Number.isFinite(boxSize) || boxSize < headerSize) break;

      if (type === 'moov') {
        const payloadLen = Math.min(256 * 1024, boxSize - headerSize);
        const moovBuf = Buffer.alloc(payloadLen);
        const moovRead = fs.readSync(fd, moovBuf, 0, payloadLen, offset + headerSize);
        return parseMvhdCreationTime(moovBuf.subarray(0, moovRead));
      }
      offset += boxSize;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function extractMediaCaptureDate(
  filePath: string,
  extWithDot: string,
  stat: fs.Stats
): { takenAt: string; modifiedAt: string; createdAt: string } {
  const modifiedIso = stat.mtime.toISOString();
  const birthMs = stat.birthtimeMs && Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0
    ? stat.birthtimeMs
    : stat.mtimeMs;
  const createdIso = new Date(birthMs).toISOString();
  const ext = extWithDot.toLowerCase();

  let embedded: string | null = null;
  try {
    if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp') {
      const fd = fs.openSync(filePath, 'r');
      try {
        const readSize = Math.min(stat.size, 128 * 1024);
        const buf = Buffer.alloc(readSize);
        const bytes = fs.readSync(fd, buf, 0, readSize, 0);
        const slice = buf.subarray(0, bytes);
        if (ext === '.jpg' || ext === '.jpeg') embedded = extractJpegDate(slice);
        else if (ext === '.png') embedded = extractPngDate(slice);
        else if (ext === '.webp') embedded = extractWebpDate(slice);
      } finally {
        fs.closeSync(fd);
      }
    } else if (ext === '.mp4' || ext === '.mov' || ext === '.m4v' || ext === '.m4a') {
      embedded = extractMp4CreationDate(filePath, stat.size);
    }
  } catch {
    embedded = null;
  }

  // When no embedded capture tag exists, prefer the older sensible filesystem timestamp
  // so Linux file-upload/copy birthtime does not overwrite an older file mtime.
  const fallbackMs = stat.mtimeMs > 0 ? Math.min(birthMs, stat.mtimeMs) : birthMs;
  const takenAt = embedded || new Date(fallbackMs).toISOString();

  return {
    takenAt,
    modifiedAt: modifiedIso,
    createdAt: createdIso,
  };
}
