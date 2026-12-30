/**
 * Neutral timeline to AAF (`.aaf`) (FL-2015), written from the published Microsoft Compound File
 * Binary (MS-CFB v3) and AMWA AAF Object / Structured Storage specifications with no vendor code.
 *
 * Writes a top-level CompositionMob with TimelineMobSlots for video, audio and timecode, an
 * EventMobSlot for markers, MasterMobs and SourceMobs with NetworkLocators naming each clip's
 * external file, overlapping Transition segments, Audio Gain / fade parameters, and Timewarp
 * speed maps. Titles, picture moves, effects, grades and nests are reported by `sendBackReport`.
 */
import type { Clip, Marker, Timeline, Track, TrackChild } from 'src/utils/studio-interchange/model.js';
import { seconds } from 'src/utils/studio-interchange/model.js';

/* ---------------------------------------------------------------- MS-CFB v3 writer */

const CFB_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const SECTOR_SIZE = 512;
const MINI_SECTOR_SIZE = 64;
const MINI_CUTOFF = 4096;
const END_OF_CHAIN = 0xff_ff_ff_fe;
const FREE_SECT = 0xff_ff_ff_ff;
const FAT_SECT = 0xff_ff_ff_fd;
const DIFAT_SECT = 0xff_ff_ff_fc;
const NO_STREAM = 0xff_ff_ff_ff;
const DIR_ENTRY_SIZE = 128;

/** AAF Structured Storage root CLSID (512-byte sectors). */
const AAF_ROOT_CLSID = '42464141-000d-4d4f-060e-2b34010101ff';

const guidBytes = (uuid: string): Buffer => {
  const [d1, d2, d3, d4, d5] = uuid.split('-');
  return Buffer.concat([
    Buffer.from(d1, 'hex').reverse(),
    Buffer.from(d2, 'hex').reverse(),
    Buffer.from(d3, 'hex').reverse(),
    Buffer.from(d4, 'hex'),
    Buffer.from(d5, 'hex'),
  ]);
};

type CfbStorageNode = {
  kind: 'storage';
  name: string;
  clsid: string;
  children: CfbNode[];
};

type CfbStreamNode = {
  kind: 'stream';
  name: string;
  data: Buffer;
};

type CfbNode = CfbStorageNode | CfbStreamNode;

type FlatEntry = {
  id: number;
  name: string;
  type: 1 | 2 | 5;
  color: 0 | 1;
  clsid: string;
  left: number;
  right: number;
  child: number;
  start: number;
  size: number;
  data?: Buffer;
};

const compareCfbName = (a: string, b: string): number => {
  if (a.length !== b.length) {
    return a.length - b.length;
  }
  const ua = a.toUpperCase();
  const ub = b.toUpperCase();
  for (let i = 0; i < ua.length; i++) {
    const diff = ua.charCodeAt(i) - ub.charCodeAt(i);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
};

const writeCfb = (root: CfbStorageNode): Buffer => {
  const entries: FlatEntry[] = [];

  const addNode = (node: CfbNode, isRoot: boolean): number => {
    const id = entries.length;
    if (node.kind === 'stream') {
      entries.push({
        id,
        name: node.name,
        type: 2,
        color: 1,
        clsid: '00000000-0000-0000-0000-000000000000',
        left: NO_STREAM,
        right: NO_STREAM,
        child: NO_STREAM,
        start: END_OF_CHAIN,
        size: node.data.length,
        data: node.data,
      });
      return id;
    }
    const entry: FlatEntry = {
      id,
      name: node.name,
      type: isRoot ? 5 : 1,
      color: 1,
      clsid: node.clsid,
      left: NO_STREAM,
      right: NO_STREAM,
      child: NO_STREAM,
      start: 0,
      size: 0,
    };
    entries.push(entry);
    if (node.children.length > 0) {
      const sorted = node.children.toSorted((a, b) => compareCfbName(a.name, b.name));
      const childIds = sorted.map((child) => addNode(child, false));
      const maxDepth = Math.floor(Math.log2(childIds.length));
      const buildBst = (lo: number, hi: number, depth: number): number => {
        if (lo > hi) {
          return NO_STREAM;
        }
        const mid = (lo + hi) >> 1;
        const childEntry = entries[childIds[mid]];
        childEntry.color = depth === maxDepth && maxDepth > 0 ? 0 : 1;
        childEntry.left = buildBst(lo, mid - 1, depth + 1);
        childEntry.right = buildBst(mid + 1, hi, depth + 1);
        return childIds[mid];
      };
      entry.child = buildBst(0, childIds.length - 1, 0);
      entries[entry.child].color = 1;
    }
    return id;
  };

  addNode(root, true);

  // Allocate mini-stream for streams smaller than MINI_CUTOFF.
  const miniChunks: Buffer[] = [];
  const miniFat: number[] = [];
  for (const entry of entries) {
    if (entry.type !== 2 || !entry.data || entry.data.length === 0 || entry.data.length >= MINI_CUTOFF) {
      continue;
    }
    const firstMini = miniFat.length;
    const count = Math.ceil(entry.data.length / MINI_SECTOR_SIZE);
    const padded = Buffer.alloc(count * MINI_SECTOR_SIZE);
    entry.data.copy(padded);
    miniChunks.push(padded);
    for (let i = 0; i < count; i++) {
      miniFat.push(i + 1 < count ? firstMini + i + 1 : END_OF_CHAIN);
    }
    entry.start = firstMini;
  }
  const miniStream = Buffer.concat(miniChunks);

  // Allocate regular 512-byte sectors.
  const sectors: Buffer[] = [];
  const fat: number[] = [];

  const writeChain = (data: Buffer): number => {
    if (data.length === 0) {
      return END_OF_CHAIN;
    }
    const first = sectors.length;
    const count = Math.ceil(data.length / SECTOR_SIZE);
    for (let i = 0; i < count; i++) {
      const sector = Buffer.alloc(SECTOR_SIZE);
      data.copy(sector, 0, i * SECTOR_SIZE, Math.min(data.length, (i + 1) * SECTOR_SIZE));
      sectors.push(sector);
      fat.push(i + 1 < count ? first + i + 1 : END_OF_CHAIN);
    }
    return first;
  };

  // Root entry holds the mini-stream.
  const rootEntry = entries[0];
  let firstMiniFat = END_OF_CHAIN;
  let miniFatSectors = 0;
  if (miniStream.length > 0) {
    rootEntry.start = writeChain(miniStream);
    rootEntry.size = miniStream.length;
    const miniFatEntries = Math.ceil(miniFat.length / (SECTOR_SIZE / 4)) * (SECTOR_SIZE / 4);
    const miniFatBuf = Buffer.alloc(miniFatEntries * 4);
    for (let i = 0; i < miniFatEntries; i++) {
      miniFatBuf.writeUInt32LE(i < miniFat.length ? miniFat[i] : FREE_SECT, i * 4);
    }
    firstMiniFat = writeChain(miniFatBuf);
    miniFatSectors = miniFatBuf.length / SECTOR_SIZE;
  } else {
    rootEntry.start = END_OF_CHAIN;
    rootEntry.size = 0;
  }

  // Regular streams (>= MINI_CUTOFF).
  for (const entry of entries) {
    if (entry.type === 2 && entry.data && entry.data.length >= MINI_CUTOFF) {
      entry.start = writeChain(entry.data);
    }
  }

  // Directory stream.
  const dirEntryCount = Math.ceil(entries.length / (SECTOR_SIZE / DIR_ENTRY_SIZE)) * (SECTOR_SIZE / DIR_ENTRY_SIZE);
  const dirBuf = Buffer.alloc(dirEntryCount * DIR_ENTRY_SIZE);
  for (let i = 0; i < dirEntryCount; i++) {
    const at = i * DIR_ENTRY_SIZE;
    if (i >= entries.length) {
      dirBuf.writeUInt32LE(NO_STREAM, at + 68);
      dirBuf.writeUInt32LE(NO_STREAM, at + 72);
      dirBuf.writeUInt32LE(NO_STREAM, at + 76);
      continue;
    }
    const entry = entries[i];
    const nameBytes = Buffer.from(`${entry.name.slice(0, 31)}\0`, 'utf16le');
    nameBytes.copy(dirBuf, at);
    dirBuf.writeUInt16LE(nameBytes.length, at + 64);
    dirBuf.writeUInt8(entry.type, at + 66);
    dirBuf.writeUInt8(entry.color, at + 67);
    dirBuf.writeUInt32LE(entry.left, at + 68);
    dirBuf.writeUInt32LE(entry.right, at + 72);
    dirBuf.writeUInt32LE(entry.child, at + 76);
    guidBytes(entry.clsid).copy(dirBuf, at + 80);
    dirBuf.writeUInt32LE(entry.start, at + 116);
    dirBuf.writeUInt32LE(entry.size, at + 120);
  }
  const firstDirectory = writeChain(dirBuf);

  // Compute FAT & DIFAT sector counts.
  const perFat = SECTOR_SIZE / 4;
  const perDifat = perFat - 1;
  let fatSectors = 1;
  let difatSectors = 0;
  while (true) {
    const total = sectors.length + fatSectors + difatSectors;
    const neededFat = Math.ceil(total / perFat);
    const neededDifat = neededFat > 109 ? Math.ceil((neededFat - 109) / perDifat) : 0;
    if (neededFat === fatSectors && neededDifat === difatSectors) {
      break;
    }
    fatSectors = neededFat;
    difatSectors = neededDifat;
  }

  const difatIds: number[] = [];
  for (let i = 0; i < difatSectors; i++) {
    difatIds.push(sectors.length + i);
  }
  const fatIds: number[] = [];
  for (let i = 0; i < fatSectors; i++) {
    fatIds.push(sectors.length + difatSectors + i);
  }

  for (let i = 0; i < difatSectors; i++) {
    fat.push(DIFAT_SECT);
  }
  for (let i = 0; i < fatSectors; i++) {
    fat.push(FAT_SECT);
  }
  while (fat.length < fatSectors * perFat) {
    fat.push(FREE_SECT);
  }

  // Write DIFAT sectors.
  for (let i = 0; i < difatSectors; i++) {
    const sector = Buffer.alloc(SECTOR_SIZE);
    const base = 109 + i * perDifat;
    for (let j = 0; j < perDifat; j++) {
      sector.writeUInt32LE(base + j < fatIds.length ? fatIds[base + j] : FREE_SECT, j * 4);
    }
    sector.writeUInt32LE(i + 1 < difatSectors ? difatIds[i + 1] : END_OF_CHAIN, perDifat * 4);
    sectors.push(sector);
  }

  // Write FAT sectors.
  for (let i = 0; i < fatSectors; i++) {
    const sector = Buffer.alloc(SECTOR_SIZE);
    for (let j = 0; j < perFat; j++) {
      sector.writeUInt32LE(fat[i * perFat + j], j * 4);
    }
    sectors.push(sector);
  }

  // Write 512-byte CFB v3 header.
  const header = Buffer.alloc(SECTOR_SIZE);
  CFB_SIGNATURE.copy(header, 0);
  header.writeUInt16LE(0x00_3e, 0x18); // minor version
  header.writeUInt16LE(0x00_03, 0x1a); // major version 3
  header.writeUInt16LE(0xff_fe, 0x1c); // little-endian
  header.writeUInt16LE(9, 0x1e); // sector shift (512)
  header.writeUInt16LE(6, 0x20); // mini sector shift (64)
  header.writeUInt32LE(0, 0x28); // directory sector count (0 for v3)
  header.writeUInt32LE(fatSectors, 0x2c);
  header.writeUInt32LE(firstDirectory, 0x30);
  header.writeUInt32LE(MINI_CUTOFF, 0x38);
  header.writeUInt32LE(firstMiniFat, 0x3c);
  header.writeUInt32LE(miniFatSectors, 0x40);
  header.writeUInt32LE(difatSectors > 0 ? difatIds[0] : END_OF_CHAIN, 0x44);
  header.writeUInt32LE(difatSectors, 0x48);
  for (let i = 0; i < 109; i++) {
    header.writeUInt32LE(i < fatIds.length ? fatIds[i] : FREE_SECT, 0x4c + i * 4);
  }

  return Buffer.concat([header, ...sectors]);
};

/* ---------------------------------------------------------------- AAF object encoding */

const SF_DATA = 0x82;
const SF_STRONG = 0x22;
const SF_STRONG_VECTOR = 0x32;
const SF_STRONG_SET = 0x3a;
const SF_WEAK = 0x02;

/** Standard AAF property IDs (AMWA AAF Object Specification). */
const PID = {
  rootHeader: 0x00_02,
  headerByteOrder: 0x3b_01,
  headerLastModified: 0x3b_02,
  headerContent: 0x3b_03,
  headerDictionary: 0x3b_04,
  headerVersion: 0x3b_05,
  headerIdentifications: 0x3b_06,
  headerObjectModelVersion: 0x3b_07,
  companyName: 0x3c_01,
  productName: 0x3c_02,
  productVersion: 0x3c_04,
  productId: 0x3c_05,
  identificationDate: 0x3c_06,
  generationAuid: 0x3c_09,
  mobs: 0x19_01,
  mobId: 0x44_01,
  mobName: 0x44_02,
  mobSlots: 0x44_03,
  lastModified: 0x44_04,
  creationTime: 0x44_05,
  usageCode: 0x44_08,
  slotId: 0x48_01,
  slotName: 0x48_02,
  slotSegment: 0x48_03,
  slotTrackNumber: 0x48_04,
  eventEditRate: 0x49_01,
  editRate: 0x4b_01,
  origin: 0x4b_02,
  dataDefinition: 0x02_01,
  length: 0x02_02,
  components: 0x10_01,
  sourceId: 0x11_01,
  sourceSlotId: 0x11_02,
  startTime: 0x12_01,
  fadeInLength: 0x12_02,
  fadeInType: 0x12_03,
  fadeOutLength: 0x12_04,
  fadeOutType: 0x12_05,
  timecodeStart: 0x15_01,
  timecodeFps: 0x15_02,
  timecodeDrop: 0x15_03,
  transitionGroup: 0x18_01,
  cutPoint: 0x18_02,
  operation: 0x0b_01,
  inputSegments: 0x0b_02,
  parameters: 0x0b_03,
  parameterDefinition: 0x4c_01,
  constantValue: 0x4d_01,
  interpolation: 0x4e_01,
  pointList: 0x4e_02,
  pointTime: 0x1a_01,
  pointValue: 0x1a_02,
  position: 0x06_01,
  comment: 0x06_02,
  essenceDescription: 0x47_01,
  locators: 0x2f_01,
  sampleRate: 0x30_01,
  descriptorLength: 0x30_02,
  storedHeight: 0x32_02,
  storedWidth: 0x32_03,
  url: 0x40_01,
  operationDefinitions: 0x26_03,
  parameterDefinitions: 0x26_04,
  dataDefinitions: 0x26_05,
  definitionId: 0x1b_01,
  definitionName: 0x1b_02,
  isTimeWarp: 0x1e_02,
  operationDataDef: 0x1e_01,
  numberInputs: 0x1e_07,
  parameterType: 0x1f_01,
} as const;

/** Standard AAF class AUIDs (AMWA AAF Object Specification). */
const CLASS = {
  header: '0d010101-0101-2f00-060e-2b3402060101',
  contentStorage: '0d010101-0101-1800-060e-2b3402060101',
  dictionary: '0d010101-0101-2200-060e-2b3402060101',
  identification: '0d010101-0101-3000-060e-2b3402060101',
  operationDefinition: '0d010101-0101-1c00-060e-2b3402060101',
  parameterDefinition: '0d010101-0101-1d00-060e-2b3402060101',
  dataDefinition: '0d010101-0101-1b00-060e-2b3402060101',
  compositionMob: '0d010101-0101-3500-060e-2b3402060101',
  masterMob: '0d010101-0101-3600-060e-2b3402060101',
  sourceMob: '0d010101-0101-3700-060e-2b3402060101',
  timelineMobSlot: '0d010101-0101-3b00-060e-2b3402060101',
  eventMobSlot: '0d010101-0101-3900-060e-2b3402060101',
  sequence: '0d010101-0101-0f00-060e-2b3402060101',
  sourceClip: '0d010101-0101-1100-060e-2b3402060101',
  filler: '0d010101-0101-0900-060e-2b3402060101',
  transition: '0d010101-0101-1700-060e-2b3402060101',
  operationGroup: '0d010101-0101-0a00-060e-2b3402060101',
  constantValue: '0d010101-0101-3d00-060e-2b3402060101',
  varyingValue: '0d010101-0101-3e00-060e-2b3402060101',
  controlPoint: '0d010101-0101-1900-060e-2b3402060101',
  commentMarker: '0d010101-0101-0800-060e-2b3402060101',
  timecode: '0d010101-0101-1400-060e-2b3402060101',
  cdciDescriptor: '0d010101-0101-2800-060e-2b3402060101',
  pcmDescriptor: '0d010101-0101-4800-060e-2b3402060101',
  networkLocator: '0d010101-0101-3200-060e-2b3402060101',
} as const;

const AUID = {
  usageTopLevel: '0d010102-0101-0700-060e-2b3404010101',
  dataPicture: '01030202-0100-0000-060e-2b3404010101',
  dataSound: '01030202-0200-0000-060e-2b3404010101',
  dataTimecode: '01030201-0100-0000-060e-2b3404010101',
  dataEvent: '01030201-0c00-0000-060e-2b3404010101',
  opVideoDissolve: '0d010101-0101-0100-060e-2b3404010101',
  opAudioDissolve: '0d010101-0101-0200-060e-2b3404010101',
  opAudioGain: '9d2ea890-0968-11d3-8a38-0050040ef7d2',
  opTimewarp: '9d2ea893-0968-11d3-8a38-0050040ef7d2',
  paramLevel: 'e4962320-2267-11d3-8a4c-0050040ef7d2',
  paramSpeedMap: '8d56827c-847e-11d5-935a-50f857c10000',
  typeRational: '03010100-0000-0000-060e-2b3401040101',
  interpLinear: '5b6c85a4-0ede-11d3-80a9-006008143e6f',
  productFrameleaf: '6672616d-656c-6561-662d-73747564696f',
  generation: '6672616d-656c-6561-662d-616166303031',
} as const;

const REF_OP_DEFS = 0;
const REF_PARAM_DEFS = 1;
const REF_DATA_DEFS = 2;

const ZERO_MOB_ID = Buffer.alloc(32);

const utf16z = (value: string) => Buffer.from(`${value}\0`, 'utf16le');
const u8 = (value: number) => Buffer.from([value & 0xff]);
const i16 = (value: number) => {
  const b = Buffer.alloc(2);
  b.writeInt16LE(value, 0);
  return b;
};
const u16 = (value: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value, 0);
  return b;
};
const i32 = (value: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(value, 0);
  return b;
};
const u32 = (value: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value, 0);
  return b;
};
const i64 = (value: number) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(Math.round(value)), 0);
  return b;
};
const rational = (num: number, den: number) => {
  const b = Buffer.alloc(8);
  b.writeInt32LE(Math.round(num), 0);
  b.writeInt32LE(Math.round(den), 4);
  return b;
};
const indirectRational = (num: number, den: number) => {
  const b = Buffer.alloc(25);
  b[0] = 0x4c;
  guidBytes(AUID.typeRational).copy(b, 1);
  b.writeInt32LE(Math.round(num), 17);
  b.writeInt32LE(Math.round(den), 21);
  return b;
};
const weakRef = (refIndex: number, keyPid: number, auid: string) => {
  const b = Buffer.alloc(21);
  b.writeUInt16LE(refIndex, 0);
  b.writeUInt16LE(keyPid, 2);
  b.writeUInt8(16, 4);
  guidBytes(auid).copy(b, 5);
  return b;
};
const timestamp = (date: Date) => {
  const b = Buffer.alloc(8);
  b.writeInt16LE(date.getUTCFullYear(), 0);
  b.writeUInt8(date.getUTCMonth() + 1, 2);
  b.writeUInt8(date.getUTCDate(), 3);
  b.writeUInt8(date.getUTCHours(), 4);
  b.writeUInt8(date.getUTCMinutes(), 5);
  b.writeUInt8(date.getUTCSeconds(), 6);
  b.writeUInt8(Math.floor(date.getUTCMilliseconds() / 4), 7);
  return b;
};

/** Deterministic SMPTE 330M UMID (32-byte MobID). */
const makeMobId = (index: number): Buffer => {
  const b = Buffer.alloc(32);
  // Standard SMPTE 330M Universal Label for AAF MobID
  Buffer.from('060a2b340101010101010f0013000000', 'hex').copy(b, 0);
  b.writeUInt32LE(0x66_72_6c_66, 16); // 'frlf'
  b.writeUInt32LE(0x00_01_00_01, 20);
  b.writeUInt32LE(0, 24);
  b.writeUInt32LE(index, 28);
  return b;
};

type PropEntry = { pid: number; form: number; data: Buffer };

const buildPropertiesStream = (props: PropEntry[]): Buffer => {
  const sorted = props.toSorted((a, b) => a.pid - b.pid);
  const header = Buffer.alloc(4 + sorted.length * 6);
  header.writeUInt8(0x4c, 0); // 'L' little-endian
  header.writeUInt8(0x20, 1); // version 32
  header.writeUInt16LE(sorted.length, 2);
  for (const [i, prop] of sorted.entries()) {
    const at = 4 + i * 6;
    header.writeUInt16LE(prop.pid, at);
    header.writeUInt16LE(prop.form, at + 2);
    header.writeUInt16LE(prop.data.length, at + 4);
  }
  return Buffer.concat([header, ...sorted.map((p) => p.data)]);
};

const buildReferencedPropertiesStream = (): Buffer => {
  const paths = [
    [PID.rootHeader, PID.headerDictionary, PID.operationDefinitions, 0],
    [PID.rootHeader, PID.headerDictionary, PID.parameterDefinitions, 0],
    [PID.rootHeader, PID.headerDictionary, PID.dataDefinitions, 0],
  ];
  const totalPids = paths.reduce((sum, path) => sum + path.length, 0);
  const buf = Buffer.alloc(1 + 2 + 4 + totalPids * 2);
  buf.writeUInt8(0x4c, 0);
  buf.writeUInt16LE(paths.length, 1);
  buf.writeUInt32LE(totalPids, 3);
  let offset = 7;
  for (const path of paths) {
    for (const pid of path) {
      buf.writeUInt16LE(pid, offset);
      offset += 2;
    }
  }
  return buf;
};

class AafObjectBuilder {
  private readonly props: PropEntry[] = [];
  private readonly children: CfbNode[] = [];

  constructor(private readonly clsid: string) {}

  data(pid: number, bytes: Buffer): this {
    this.props.push({ pid, form: SF_DATA, data: bytes });
    return this;
  }

  weak(pid: number, refIndex: number, keyPid: number, auid: string): this {
    this.props.push({ pid, form: SF_WEAK, data: weakRef(refIndex, keyPid, auid) });
    return this;
  }

  strong(pid: number, baseName: string, child: AafObjectBuilder): this {
    const childName = `${baseName}-${pid.toString(16)}`;
    this.props.push({ pid, form: SF_STRONG, data: utf16z(childName) });
    this.children.push(child.build(childName));
    return this;
  }

  vector(pid: number, baseName: string, items: AafObjectBuilder[]): this {
    if (items.length === 0) {
      return this;
    }
    const propName = `${baseName}-${pid.toString(16)}`;
    this.props.push({ pid, form: SF_STRONG_VECTOR, data: utf16z(propName) });
    const indexBuf = Buffer.alloc(12 + items.length * 4);
    indexBuf.writeUInt32LE(items.length, 0);
    indexBuf.writeUInt32LE(items.length, 4);
    indexBuf.writeUInt32LE(0xff_ff_ff_ff, 8);
    for (const [i, item] of items.entries()) {
      indexBuf.writeUInt32LE(i, 12 + i * 4);
      this.children.push(item.build(`${propName}{${i.toString(16)}}`));
    }
    this.children.push({ kind: 'stream', name: `${propName} index`, data: indexBuf });
    return this;
  }

  set(pid: number, baseName: string, keyPid: number, keySize: number, items: { key: Buffer; obj: AafObjectBuilder }[]): this {
    if (items.length === 0) {
      return this;
    }
    const propName = `${baseName}-${pid.toString(16)}`;
    this.props.push({ pid, form: SF_STRONG_SET, data: utf16z(propName) });
    const step = 8 + keySize;
    const indexBuf = Buffer.alloc(15 + items.length * step);
    indexBuf.writeUInt32LE(items.length, 0);
    indexBuf.writeUInt32LE(items.length, 4);
    indexBuf.writeUInt32LE(0xff_ff_ff_ff, 8);
    indexBuf.writeUInt16LE(keyPid, 12);
    indexBuf.writeUInt8(keySize, 14);
    for (const [i, { key, obj }] of items.entries()) {
      const at = 15 + i * step;
      indexBuf.writeUInt32LE(i, at);
      indexBuf.writeUInt32LE(1, at + 4);
      key.copy(indexBuf, at + 8, 0, keySize);
      this.children.push(obj.build(`${propName}{${i.toString(16)}}`));
    }
    this.children.push({ kind: 'stream', name: `${propName} index`, data: indexBuf });
    return this;
  }

  build(name: string): CfbStorageNode {
    return {
      kind: 'storage',
      name,
      clsid: this.clsid,
      children: [{ kind: 'stream', name: 'properties', data: buildPropertiesStream(this.props) }, ...this.children],
    };
  }
}

/* ---------------------------------------------------------------- Neutral timeline to AAF */

const encodePath = (path: string) =>
  path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');

const fileUrl = (key: string) => (/^[a-z]+:\/\//i.test(key) ? key : `file:///${encodePath(key.replace(/^\/+/, ''))}`);

const childDurationSeconds = (child: TrackChild) =>
  child.type === 'transition' ? 0 : child.sourceRange ? seconds(child.sourceRange.duration) : 0;

type MediaEntry = {
  sourceMobId: Buffer;
  key: string;
  name: string;
  hasVideo: boolean;
  hasAudio: boolean;
  maxEndFrames: number;
  width: number;
  height: number;
};

type MasterEntry = {
  mobId: Buffer;
  clipName: string;
  media: MediaEntry;
};

export const writeAaf = (timeline: Timeline): Buffer => {
  const { num, den } = timeline.rate;
  const fps = num / den;
  const toFrames = (sec: number) => Math.max(0, Math.round(sec * fps));
  const now = new Date('2026-01-01T00:00:00Z');
  const nowBytes = timestamp(now);

  let nextMobCounter = 1;
  const mediaByKey = new Map<string, MediaEntry>();
  const masterByPair = new Map<string, MasterEntry>();

  const ensureMaster = (clip: Clip, trackKind: Track['kind']): MasterEntry | null => {
    const ref = clip.mediaReference;
    if (ref.kind !== 'external') {
      return null;
    }
    let media = mediaByKey.get(ref.key);
    if (!media) {
      media = {
        sourceMobId: makeMobId(nextMobCounter++),
        key: ref.key,
        name: ref.name,
        hasVideo: trackKind === 'video' || ref.facts?.kind === 'video' || ref.facts?.kind === 'image',
        hasAudio: trackKind === 'audio' || ref.facts?.kind === 'audio',
        maxEndFrames: 0,
        width: ref.facts?.width ?? timeline.canvas.width,
        height: ref.facts?.height ?? timeline.canvas.height,
      };
      mediaByKey.set(ref.key, media);
    } else {
      if (trackKind === 'video') {
        media.hasVideo = true;
      } else {
        media.hasAudio = true;
      }
    }
    const speed = Math.abs(clip.frameleaf?.speed ?? 1) || 1;
    const endFrames = toFrames(seconds(clip.sourceRange.startTime) + seconds(clip.sourceRange.duration) * speed);
    media.maxEndFrames = Math.max(media.maxEndFrames, endFrames, 1);

    const pairKey = `${ref.key}\0${clip.name}`;
    let master = masterByPair.get(pairKey);
    if (!master) {
      master = {
        mobId: makeMobId(nextMobCounter++),
        clipName: clip.name,
        media,
      };
      masterByPair.set(pairKey, master);
    }
    return master;
  };

  // Build tracks first so every referenced media file is registered.
  const compositionSlots: AafObjectBuilder[] = [];
  let nextSlotId = 1;
  let videoTrackNum = 1;
  let audioTrackNum = 1;
  let totalTimelineFrames = 0;

  const buildTrackSlot = (track: Track): AafObjectBuilder => {
    const isVideo = track.kind === 'video';
    const dataDef = isVideo ? AUID.dataPicture : AUID.dataSound;
    const components: AafObjectBuilder[] = [];

    // Pre-pass: compute per-child transition overlaps so AAF's overlapping Transition model matches
    // the neutral timeline's cut-point model.
    type ItemSlot = {
      child: TrackChild;
      durationFrames: number;
      extendRight: number;
      extendLeft: number;
    };
    const items: ItemSlot[] = [];
    const pendingTransitions: Map<number, { inFrames: number; outFrames: number }> = new Map();

    for (const child of track.children) {
      if (child.type === 'transition') {
        const inFrames = toFrames(seconds(child.inOffset));
        const outFrames = toFrames(seconds(child.outOffset));
        if (inFrames + outFrames > 0) {
          pendingTransitions.set(items.length, { inFrames, outFrames });
        }
        continue;
      }
      items.push({
        child,
        durationFrames: toFrames(childDurationSeconds(child)),
        extendRight: 0,
        extendLeft: 0,
      });
    }

    for (const [idx, tr] of pendingTransitions) {
      const prev = idx > 0 ? items[idx - 1] : undefined;
      const next = idx < items.length ? items[idx] : undefined;
      if (prev && next) {
        prev.extendRight = tr.outFrames;
        next.extendLeft = tr.inFrames;
      }
    }

    let trackFrames = 0;
    for (const [idx, item] of items.entries()) {
      const tr = pendingTransitions.get(idx);
      if (tr && idx > 0) {
        const totalTr = tr.inFrames + tr.outFrames;
        const opGroup = new AafObjectBuilder(CLASS.operationGroup)
          .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, dataDef)
          .data(PID.length, i64(totalTr))
          .weak(PID.operation, REF_OP_DEFS, PID.definitionId, isVideo ? AUID.opVideoDissolve : AUID.opAudioDissolve);
        const transition = new AafObjectBuilder(CLASS.transition)
          .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, dataDef)
          .data(PID.length, i64(totalTr))
          .data(PID.cutPoint, i64(tr.inFrames))
          .strong(PID.transitionGroup, 'OperationGroup', opGroup);
        components.push(transition);
        trackFrames -= totalTr;
      }

      const aafLength = item.durationFrames + item.extendLeft + item.extendRight;
      if (aafLength <= 0) {
        continue;
      }
      trackFrames += aafLength;

      const { child } = item;
      if (
        child.type === 'gap' ||
        child.type === 'stack' ||
        (child.type === 'clip' && child.mediaReference.kind === 'generator')
      ) {
        components.push(
          new AafObjectBuilder(CLASS.filler)
            .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, dataDef)
            .data(PID.length, i64(aafLength)),
        );
        continue;
      }

      const clip = child as Clip;
      const master = ensureMaster(clip, track.kind);
      const speed = clip.frameleaf?.speed ?? 1;
      const absSpeed = Math.abs(speed) || 1;
      const rawStart = toFrames(seconds(clip.sourceRange.startTime));
      const sourceStart = Math.max(0, rawStart - item.extendLeft);
      const sourceClipLength = speed !== 1 ? Math.max(1, Math.round(aafLength * absSpeed)) : aafLength;

      const sourceClip = new AafObjectBuilder(CLASS.sourceClip)
        .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, dataDef)
        .data(PID.length, i64(sourceClipLength))
        .data(PID.sourceId, master ? master.mobId : ZERO_MOB_ID)
        .data(PID.sourceSlotId, u32(isVideo ? 1 : 2))
        .data(PID.startTime, i64(sourceStart));

      if (!isVideo) {
        const fadeIn = clip.frameleaf?.fadeInSeconds ? toFrames(clip.frameleaf.fadeInSeconds) : 0;
        const fadeOut = clip.frameleaf?.fadeOutSeconds ? toFrames(clip.frameleaf.fadeOutSeconds) : 0;
        if (fadeIn > 0) {
          sourceClip.data(PID.fadeInLength, i64(fadeIn)).data(PID.fadeInType, u32(1));
        }
        if (fadeOut > 0) {
          sourceClip.data(PID.fadeOutLength, i64(fadeOut)).data(PID.fadeOutType, u32(1));
        }
      }

      let segment: AafObjectBuilder = sourceClip;

      // Wrap with Timewarp OperationGroup when retimed or reversed.
      if (speed !== 1) {
        const speedNum = Math.round(speed * 1000);
        const speedDen = 1000;
        const ptStart = new AafObjectBuilder(CLASS.controlPoint)
          .data(PID.pointTime, rational(0, 1))
          .data(PID.pointValue, indirectRational(speedNum, speedDen));
        const ptEnd = new AafObjectBuilder(CLASS.controlPoint)
          .data(PID.pointTime, rational(1, 1))
          .data(PID.pointValue, indirectRational(speedNum, speedDen));
        const varying = new AafObjectBuilder(CLASS.varyingValue)
          .weak(PID.parameterDefinition, REF_PARAM_DEFS, PID.definitionId, AUID.paramSpeedMap)
          .data(PID.interpolation, guidBytes(AUID.interpLinear))
          .vector(PID.pointList, 'PointList', [ptStart, ptEnd]);
        segment = new AafObjectBuilder(CLASS.operationGroup)
          .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, dataDef)
          .data(PID.length, i64(aafLength))
          .weak(PID.operation, REF_OP_DEFS, PID.definitionId, AUID.opTimewarp)
          .vector(PID.inputSegments, 'InputSegments', [segment])
          .vector(PID.parameters, 'Parameters', [varying]);
      }

      // Wrap with Audio Gain OperationGroup when audio level is adjusted.
      if (!isVideo && clip.frameleaf?.volumeDb && clip.frameleaf.volumeDb !== 0) {
        const linear = Math.round(10 ** (clip.frameleaf.volumeDb / 20) * 10_000);
        const levelParam = new AafObjectBuilder(CLASS.constantValue)
          .weak(PID.parameterDefinition, REF_PARAM_DEFS, PID.definitionId, AUID.paramLevel)
          .data(PID.constantValue, rational(linear, 10_000));
        segment = new AafObjectBuilder(CLASS.operationGroup)
          .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, dataDef)
          .data(PID.length, i64(aafLength))
          .weak(PID.operation, REF_OP_DEFS, PID.definitionId, AUID.opAudioGain)
          .vector(PID.inputSegments, 'InputSegments', [segment])
          .vector(PID.parameters, 'Parameters', [levelParam]);
      }

      components.push(segment);
    }

    totalTimelineFrames = Math.max(totalTimelineFrames, trackFrames);

    const sequence = new AafObjectBuilder(CLASS.sequence)
      .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, dataDef)
      .data(PID.length, i64(trackFrames))
      .vector(PID.components, 'Components', components);

    const trackNum = isVideo ? videoTrackNum++ : audioTrackNum++;
    return new AafObjectBuilder(CLASS.timelineMobSlot)
      .data(PID.slotId, u32(nextSlotId++))
      .data(PID.slotName, utf16z(track.name || `${isVideo ? 'V' : 'A'}${trackNum}`))
      .data(PID.slotTrackNumber, u32(trackNum))
      .data(PID.editRate, rational(num, den))
      .data(PID.origin, i64(0))
      .strong(PID.slotSegment, 'Segment', sequence);
  };

  for (const track of timeline.tracks) {
    compositionSlots.push(buildTrackSlot(track));
  }

  // Timecode track (01:00:00:00 default unless timeline specifies startTimecode).
  const tcStartFrames = toFrames(timeline.startTimecode?.seconds ?? 3600);
  const tcSegment = new AafObjectBuilder(CLASS.timecode)
    .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, AUID.dataTimecode)
    .data(PID.length, i64(Math.max(1, totalTimelineFrames)))
    .data(PID.timecodeStart, i64(tcStartFrames))
    .data(PID.timecodeFps, u16(Math.round(fps)))
    .data(PID.timecodeDrop, u8(timeline.startTimecode?.dropFrame ? 1 : 0));
  compositionSlots.push(
    new AafObjectBuilder(CLASS.timelineMobSlot)
      .data(PID.slotId, u32(nextSlotId++))
      .data(PID.slotName, utf16z('TC1'))
      .data(PID.slotTrackNumber, u32(1))
      .data(PID.editRate, rational(num, den))
      .data(PID.origin, i64(0))
      .strong(PID.slotSegment, 'Segment', tcSegment),
  );

  // EventMobSlot for timeline markers.
  if (timeline.markers && timeline.markers.length > 0) {
    const markerEvents = timeline.markers.map((marker: Marker) =>
      new AafObjectBuilder(CLASS.commentMarker)
        .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, AUID.dataEvent)
        .data(PID.position, i64(toFrames(seconds(marker.markedRange.startTime))))
        .data(PID.comment, utf16z(marker.name || marker.note || 'Marker')),
    );
    const markerSeq = new AafObjectBuilder(CLASS.sequence)
      .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, AUID.dataEvent)
      .vector(PID.components, 'Components', markerEvents);
    compositionSlots.push(
      new AafObjectBuilder(CLASS.eventMobSlot)
        .data(PID.slotId, u32(nextSlotId++))
        .data(PID.slotName, utf16z('Markers'))
        .data(PID.eventEditRate, rational(num, den))
        .strong(PID.slotSegment, 'Segment', markerSeq),
    );
  }

  // Assemble Mobs: CompositionMob + MasterMobs + SourceMobs.
  const mobEntries: { key: Buffer; obj: AafObjectBuilder }[] = [];

  const compMobId = makeMobId(nextMobCounter++);
  const compMob = new AafObjectBuilder(CLASS.compositionMob)
    .data(PID.mobId, compMobId)
    .data(PID.mobName, utf16z(timeline.name || 'Sequence'))
    .data(PID.lastModified, nowBytes)
    .data(PID.creationTime, nowBytes)
    .data(PID.usageCode, guidBytes(AUID.usageTopLevel))
    .vector(PID.mobSlots, 'Slots', compositionSlots);
  mobEntries.push({ key: compMobId, obj: compMob });

  for (const master of masterByPair.values()) {
    const slots: AafObjectBuilder[] = [];
    if (master.media.hasVideo) {
      const refClip = new AafObjectBuilder(CLASS.sourceClip)
        .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, AUID.dataPicture)
        .data(PID.length, i64(master.media.maxEndFrames))
        .data(PID.sourceId, master.media.sourceMobId)
        .data(PID.sourceSlotId, u32(1))
        .data(PID.startTime, i64(0));
      slots.push(
        new AafObjectBuilder(CLASS.timelineMobSlot)
          .data(PID.slotId, u32(1))
          .data(PID.slotTrackNumber, u32(1))
          .data(PID.editRate, rational(num, den))
          .data(PID.origin, i64(0))
          .strong(PID.slotSegment, 'Segment', refClip),
      );
    }
    if (master.media.hasAudio) {
      const refClip = new AafObjectBuilder(CLASS.sourceClip)
        .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, AUID.dataSound)
        .data(PID.length, i64(master.media.maxEndFrames))
        .data(PID.sourceId, master.media.sourceMobId)
        .data(PID.sourceSlotId, u32(2))
        .data(PID.startTime, i64(0));
      slots.push(
        new AafObjectBuilder(CLASS.timelineMobSlot)
          .data(PID.slotId, u32(2))
          .data(PID.slotTrackNumber, u32(1))
          .data(PID.editRate, rational(num, den))
          .data(PID.origin, i64(0))
          .strong(PID.slotSegment, 'Segment', refClip),
      );
    }
    const masterMob = new AafObjectBuilder(CLASS.masterMob)
      .data(PID.mobId, master.mobId)
      .data(PID.mobName, utf16z(master.clipName))
      .data(PID.lastModified, nowBytes)
      .data(PID.creationTime, nowBytes)
      .vector(PID.mobSlots, 'Slots', slots);
    mobEntries.push({ key: master.mobId, obj: masterMob });
  }

  for (const media of mediaByKey.values()) {
    const locator = new AafObjectBuilder(CLASS.networkLocator).data(PID.url, utf16z(fileUrl(media.key)));
    const descriptor = new AafObjectBuilder(media.hasVideo ? CLASS.cdciDescriptor : CLASS.pcmDescriptor)
      .data(PID.sampleRate, rational(num, den))
      .data(PID.descriptorLength, i64(media.maxEndFrames))
      .vector(PID.locators, 'Locator', [locator]);
    if (media.hasVideo) {
      descriptor.data(PID.storedWidth, u32(media.width)).data(PID.storedHeight, u32(media.height));
    }
    const slots: AafObjectBuilder[] = [];
    if (media.hasVideo) {
      const clip = new AafObjectBuilder(CLASS.sourceClip)
        .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, AUID.dataPicture)
        .data(PID.length, i64(media.maxEndFrames))
        .data(PID.sourceId, ZERO_MOB_ID)
        .data(PID.sourceSlotId, u32(0))
        .data(PID.startTime, i64(0));
      slots.push(
        new AafObjectBuilder(CLASS.timelineMobSlot)
          .data(PID.slotId, u32(1))
          .data(PID.slotTrackNumber, u32(1))
          .data(PID.editRate, rational(num, den))
          .data(PID.origin, i64(0))
          .strong(PID.slotSegment, 'Segment', clip),
      );
    }
    if (media.hasAudio) {
      const clip = new AafObjectBuilder(CLASS.sourceClip)
        .weak(PID.dataDefinition, REF_DATA_DEFS, PID.definitionId, AUID.dataSound)
        .data(PID.length, i64(media.maxEndFrames))
        .data(PID.sourceId, ZERO_MOB_ID)
        .data(PID.sourceSlotId, u32(0))
        .data(PID.startTime, i64(0));
      slots.push(
        new AafObjectBuilder(CLASS.timelineMobSlot)
          .data(PID.slotId, u32(2))
          .data(PID.slotTrackNumber, u32(1))
          .data(PID.editRate, rational(num, den))
          .data(PID.origin, i64(0))
          .strong(PID.slotSegment, 'Segment', clip),
      );
    }
    const sourceMob = new AafObjectBuilder(CLASS.sourceMob)
      .data(PID.mobId, media.sourceMobId)
      .data(PID.mobName, utf16z(media.name))
      .data(PID.lastModified, nowBytes)
      .data(PID.creationTime, nowBytes)
      .vector(PID.mobSlots, 'Slots', slots)
      .strong(PID.essenceDescription, 'EssenceDescription', descriptor);
    mobEntries.push({ key: media.sourceMobId, obj: sourceMob });
  }

  // Dictionary: OperationDefinitions, ParameterDefinitions, DataDefinitions.
  const opDef = (id: string, name: string, dataDef: string, isTimeWarp: boolean, numInputs: number) => ({
    key: guidBytes(id),
    obj: new AafObjectBuilder(CLASS.operationDefinition)
      .data(PID.definitionId, guidBytes(id))
      .data(PID.definitionName, utf16z(name))
      .weak(PID.operationDataDef, REF_DATA_DEFS, PID.definitionId, dataDef)
      .data(PID.isTimeWarp, u8(isTimeWarp ? 1 : 0))
      .data(PID.numberInputs, i32(numInputs)),
  });

  const paramDef = (id: string, name: string) => ({
    key: guidBytes(id),
    obj: new AafObjectBuilder(CLASS.parameterDefinition)
      .data(PID.definitionId, guidBytes(id))
      .data(PID.definitionName, utf16z(name))
      .data(PID.parameterType, guidBytes(AUID.typeRational)),
  });

  const dataDefObj = (id: string, name: string) => ({
    key: guidBytes(id),
    obj: new AafObjectBuilder(CLASS.dataDefinition)
      .data(PID.definitionId, guidBytes(id))
      .data(PID.definitionName, utf16z(name)),
  });

  const dictionary = new AafObjectBuilder(CLASS.dictionary)
    .set(PID.operationDefinitions, 'OperationDefinitions', PID.definitionId, 16, [
      opDef(AUID.opVideoDissolve, 'VideoDissolve', AUID.dataPicture, false, 2),
      opDef(AUID.opAudioDissolve, 'AudioDissolve', AUID.dataSound, false, 2),
      opDef(AUID.opAudioGain, 'Audio Gain', AUID.dataSound, false, 1),
      opDef(AUID.opTimewarp, 'Motion Control', AUID.dataPicture, true, 1),
    ])
    .set(PID.parameterDefinitions, 'ParameterDefinitions', PID.definitionId, 16, [
      paramDef(AUID.paramLevel, 'Amplitude'),
      paramDef(AUID.paramSpeedMap, 'SpeedRatio'),
    ])
    .set(PID.dataDefinitions, 'DataDefinitions', PID.definitionId, 16, [
      dataDefObj(AUID.dataPicture, 'Picture'),
      dataDefObj(AUID.dataSound, 'Sound'),
      dataDefObj(AUID.dataTimecode, 'Timecode'),
      dataDefObj(AUID.dataEvent, 'DescriptiveMetadata'),
    ]);

  const content = new AafObjectBuilder(CLASS.contentStorage).set(PID.mobs, 'Mobs', PID.mobId, 32, mobEntries);

  const identification = new AafObjectBuilder(CLASS.identification)
    .data(PID.companyName, utf16z('Frameleaf'))
    .data(PID.productName, utf16z('Frameleaf Studio'))
    .data(PID.productVersion, utf16z('1.0'))
    .data(PID.productId, guidBytes(AUID.productFrameleaf))
    .data(PID.identificationDate, nowBytes)
    .data(PID.generationAuid, guidBytes(AUID.generation));

  const versionBuf = Buffer.concat([i16(1), i16(2)]);
  const header = new AafObjectBuilder(CLASS.header)
    .data(PID.headerByteOrder, u16(0x49_49))
    .data(PID.headerLastModified, nowBytes)
    .strong(PID.headerContent, 'Content', content)
    .strong(PID.headerDictionary, 'Dictionary', dictionary)
    .data(PID.headerVersion, versionBuf)
    .vector(PID.headerIdentifications, 'IdentificationList', [identification])
    .data(PID.headerObjectModelVersion, u32(1));

  const rootNode: CfbStorageNode = {
    kind: 'storage',
    name: 'Root Entry',
    clsid: AAF_ROOT_CLSID,
    children: [
      {
        kind: 'stream',
        name: 'properties',
        data: buildPropertiesStream([{ pid: PID.rootHeader, form: SF_STRONG, data: utf16z('Header-2') }]),
      },
      {
        kind: 'stream',
        name: 'referenced properties',
        data: buildReferencedPropertiesStream(),
      },
      header.build('Header-2'),
    ],
  };

  return writeCfb(rootNode);
};
