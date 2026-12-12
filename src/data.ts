import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { resolve } from 'path'
import type {
  RootData, LevelData, GongfaEntry, ShenTongEntry, FuXiuEntry,
  WeaponOrArmorEntry, PillEntry, BodyLevelEntry, ResonanceData, BreakthroughRates,
} from './types'

/** 包内预设模板目录（仅作模板，不直接读取） */
const DEFAULTS_DIR = resolve(__dirname, '../defaults')
/** 实际数据目录名（位于 Koishi 实例目录的 data 下） */
const DATA_SUBDIR = 'wj6y3-xiuxian'

export interface GameData {
  gongfa: Record<string, GongfaEntry>
  shentong: Record<string, ShenTongEntry>
  fuxiu: Record<string, FuXiuEntry>
  tiers: Record<string, string>
  resonance: ResonanceData
  levels: Record<string, LevelData>
  breakRates: BreakthroughRates
  bodyLevels: Record<string, BodyLevelEntry>
  sectPositions: Record<string, { position: number }>
  bounty: Record<string, any>
  pills: Record<string, PillEntry>
  craftPills: Record<string, any>
  furnaces: Record<string, any>
  herbs: Record<string, any>
  qiFlags: Record<string, any>
  spotQi: Record<string, any>
  shopAutoPool: Record<string, any>
  weapons: Record<string, WeaponOrArmorEntry>
  armors: Record<string, WeaponOrArmorEntry>
  roots: Record<string, RootData>
}

/** data 字段 → 数据文件名 */
const DATA_FILES: Record<keyof GameData, string> = {
  gongfa: '功法加成.json',
  shentong: '神通手段.json',
  fuxiu: '輔修功法.json',
  tiers: '品階ID.json',
  resonance: '境界共鳴.json',
  levels: '境界屬性.json',
  breakRates: '突破概率.json',
  bodyLevels: '練體境界.json',
  sectPositions: '宗門職位.json',
  bounty: '懸賞令.json',
  pills: '丹藥屬性.json',
  craftPills: '煉丹丹藥.json',
  furnaces: '煉丹爐.json',
  herbs: '煉丹藥材.json',
  qiFlags: '聚靈旗.json',
  spotQi: '洞府靈氣.json',
  shopAutoPool: '坊市自動上架.json',
  weapons: '武器屬性.json',
  armors: '防具屬性.json',
  roots: '靈根屬性.json',
}

/** 游戏数据；apply() 开头调用 initData 后才可读取 */
export const data = {} as GameData

function readJson(path: string, label: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'))
  } catch (e: any) {
    throw new Error(`${label}读取或解析失败（${path}）：${e?.message ?? e}`)
  }
}

function isPlainObject(v: any): v is Record<string, any> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function typeOf(v: any): string {
  return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
}

/**
 * 对照预设递归比对：只检查「预设有、当前缺」的键与类型不一致。
 * 数组与基本型别只比对类型；玩家新增的键不检查。
 */
function compareFields(def: any, cur: any, path: string[], report: (path: string[], reason: string) => void) {
  if (isPlainObject(def)) {
    if (!isPlainObject(cur)) { report(path, `类型应为对象，实际为 ${typeOf(cur)}`); return }
    for (const key of Object.keys(def)) {
      if (!(key in cur)) { report([...path, key], path.length === 0 ? '条目缺失' : '栏位缺失'); continue }
      compareFields(def[key], cur[key], [...path, key], report)
    }
    return
  }
  if (typeOf(def) !== typeOf(cur)) report(path, `类型应为 ${typeOf(def)}，实际为 ${typeOf(cur)}`)
}

const MAX_WARN_PER_FILE = 30

// ---------- 坊市自动上架清单 ----------

/** 清单条目（以物品 ID 为键）；缺省的字段由使用方按物品清单补齐 */
export interface ShopPoolEntry { weight?: number; price?: number }
export type ShopPool = Record<string, ShopPoolEntry>

/** 解析清单：兼容旧版阵列格式（[ID, …]） */
export function parseShopPool(raw: any): ShopPool {
  const pool: ShopPool = {}
  if (Array.isArray(raw?.pool)) {
    for (const id of raw.pool) pool[String(id)] = {}
  } else if (isPlainObject(raw?.pool)) {
    for (const [id, v] of Object.entries(raw.pool)) pool[id] = isPlainObject(v) ? { ...v } : {}
  }
  return pool
}

/** 清单专用检查：条目可自由增删，只检查现有条目是否带 weight / price */
function checkShopPool(cur: any, report: (path: string[], reason: string) => void) {
  if (!isPlainObject(cur) || cur.pool === undefined) { report(['pool'], '条目缺失'); return }
  if (Array.isArray(cur.pool)) {
    report(['pool'], '旧版阵列格式（仍可使用，下次用指令增删时自动转换）')
    return
  }
  if (!isPlainObject(cur.pool)) { report(['pool'], `类型应为对象，实际为 ${typeOf(cur.pool)}`); return }
  for (const [id, v] of Object.entries(cur.pool)) {
    for (const key of ['weight', 'price']) {
      if (!isPlainObject(v) || v[key] === undefined) report([id, key], '栏位缺失')
      else if (typeof v[key] !== 'number') report([id, key], `类型应为 number，实际为 ${typeOf(v[key])}`)
    }
  }
}

/** 实际数据目录；initData 时记录 */
let dataDir = ''

function shopPoolPath(): string {
  return resolve(dataDir, DATA_FILES.shopAutoPool)
}

/** 从磁盘读取清单（保留手动修改） */
export function readShopPool(): ShopPool {
  return parseShopPool(readJson(shopPoolPath(), `修仙数据文件「${DATA_FILES.shopAutoPool}」`))
}

/**
 * 修改清单并写回磁盘：重读 → mutate → 先写暂存档再改名覆盖 → 更新内存。
 * 全程同步，不会与其他指令交错；旧版阵列条目用 fillLegacy 补齐字段。
 * 文件不是合法 JSON 时抛错，不写入。
 */
export function updateShopPool(mutate: (pool: ShopPool) => void, fillLegacy: (id: string) => ShopPoolEntry) {
  const path = shopPoolPath()
  const raw = readJson(path, `修仙数据文件「${DATA_FILES.shopAutoPool}」`)
  const pool = parseShopPool(raw)
  if (Array.isArray(raw?.pool)) {
    for (const id of Object.keys(pool)) pool[id] = fillLegacy(id)
  }
  mutate(pool)

  const lines = Object.entries(pool).map(([id, v]) => `    ${JSON.stringify(id)}: ${JSON.stringify(v)}`)
  const rest = Object.entries(raw ?? {}).filter(([k]) => k !== 'pool')
    .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`).join('')
  const body = lines.length ? `{\n${lines.join(',\n')}\n  }` : '{}'
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `{\n${rest}  "pool": ${body}\n}\n`, 'utf-8')
  renameSync(tmp, path)
  data.shopAutoPool = { ...raw, pool }
}

/**
 * 载入游戏数据：实际数据位于 <baseDir>/data/wj6y3-xiuxian/。
 * 缺失的文件从包内 defaults 复制（只重建缺失的）；已存在的文件不改动，仅对照预设检查栏位并打印警告。
 */
export function initData(baseDir: string, logger: { info(...a: any[]): void; warn(...a: any[]): void }) {
  const dir = resolve(baseDir, 'data', DATA_SUBDIR)
  mkdirSync(dir, { recursive: true })
  dataDir = dir

  for (const [key, file] of Object.entries(DATA_FILES)) {
    const path = resolve(dir, file)
    const defPath = resolve(DEFAULTS_DIR, file)
    if (!existsSync(path)) {
      copyFileSync(defPath, path)
      logger.info(`数据文件「${file}」不存在，已按预设建立：${path}`)
    }
    const cur = readJson(path, `修仙数据文件「${file}」`)

    const def = readJson(defPath, `包内预设文件「${file}」`)
    let count = 0
    const report = (p: string[], reason: string) => {
      count++
      if (count > MAX_WARN_PER_FILE) return
      const entry = p[0] ?? '(根)'
      const field = p.length > 1 ? `，栏位「${p.slice(1).join('.')}」` : ''
      logger.warn(`数据文件「${file}」条目「${entry}」${field}：${reason}`)
    }
    if (key === 'shopAutoPool') checkShopPool(cur, report)
    else compareFields(def, cur, [], report)
    if (count > MAX_WARN_PER_FILE) logger.warn(`数据文件「${file}」另有 ${count - MAX_WARN_PER_FILE} 条问题未列出`)

    ;(data as any)[key] = cur
  }
}

// ---------- 通用查表工具 ----------

/** 品阶编号 → 品阶名（品阶ID.json）；查不到返回空串 */
export function getTierName(id: number | string): string {
  return data.tiers[String(id)] ?? ''
}

export function getRoot(id: string): RootData | undefined { return data.roots[id] }
export function getLevel(id: string): LevelData | undefined { return data.levels[id] }
export function getGongfa(id: string | number): GongfaEntry | undefined { return data.gongfa[String(id)] }
export function getShenTong(id: string | number): ShenTongEntry | undefined { return data.shentong[String(id)] }
export function getFuXiu(id: string | number): FuXiuEntry | undefined { return data.fuxiu[String(id)] }
export function getPill(id: string | number): PillEntry | undefined { return data.pills[String(id)] }
export function getWeapon(id: string | number): WeaponOrArmorEntry | undefined { return data.weapons[String(id)] }
export function getArmor(id: string | number): WeaponOrArmorEntry | undefined { return data.armors[String(id)] }
export function getBodyLevel(id: string | number): BodyLevelEntry | undefined { return data.bodyLevels[String(id)] }

/**
 * 通用加权随机：按 weightOf 的权重从 items 中抽取一个。
 * 权重 ≤ 0 的项不会被抽中；items 为空或总权重为 0 时返回 undefined。
 */
export function weightedPick<T>(items: readonly T[], weightOf: (item: T) => number): T | undefined {
  let total = 0
  for (const it of items) total += Math.max(0, weightOf(it) || 0)
  if (total <= 0) return undefined
  let r = Math.random() * total
  for (const it of items) {
    const w = Math.max(0, weightOf(it) || 0)
    if (w <= 0) continue
    r -= w
    if (r <= 0) return it
  }
  // 浮点误差兜底：返回最后一个权重 > 0 的项
  for (let i = items.length - 1; i >= 0; i--) {
    if (Math.max(0, weightOf(items[i]) || 0) > 0) return items[i]
  }
  return undefined
}

/** 依权重抽取灵根，返回 [id, data] */
export function rollRoot(): [string, RootData] {
  const entries = Object.entries(data.roots)
  return weightedPick(entries, ([, v]) => v.weight) ?? entries[0]
}

/**
 * 依权重抽取灵根，返回 [id, data]。
 * 排除 ID 升序后前 excludeCount 个低阶灵根，直到剩最高阶灵根为止。
 */
export function rollRootExcluding(excludeCount: number): [string, RootData] {
  const entries = Object.entries(data.roots).sort((a, b) => Number(a[0]) - Number(b[0]))
  const available = entries.slice(Math.max(0, excludeCount))
  if (available.length === 0) return entries[entries.length - 1]
  return weightedPick(available, ([, v]) => v.weight) ?? available[available.length - 1]
}

/** 计算两个境界（"名称"）的共鸣加成 */
export function computeResonance(realmName: string, bodyName: string) {
  const stages = data.resonance.stages
  let realmStage = '', realmIdx = -1
  let bodyStage = '', bodyIdx = -1
  for (const [stage, info] of Object.entries(stages)) {
    let i = info.realm.indexOf(realmName); if (i >= 0) { realmStage = stage; realmIdx = i }
    let j = info.body.indexOf(bodyName); if (j >= 0) { bodyStage = stage; bodyIdx = j }
  }
  if (realmStage === '' || bodyStage === '') return { buff: [], desc: '无共鸣' }
  const syn = data.resonance.synergy
  if (realmStage === bodyStage) {
    const diff = Math.abs(realmIdx - bodyIdx)
    if (diff === 0) return syn.sameStageSameLevel
    if (diff === 1) return syn.sameStageDiff1
    if (diff === 2) return syn.sameStageDiff2
  }
  return syn.crossStage
}

/** 判断 skillId 属于哪类技能 */
export function getSkillType(skillId: number): 'gongfa' | 'fuxiu' | 'shentong' | null {
  const id = String(skillId)
  if (data.gongfa[id]) return 'gongfa'
  if (data.fuxiu[id]) return 'fuxiu'
  if (data.shentong[id]) return 'shentong'
  return null
}

export function getShenTongWeight(id: number): number {
  const st = data.shentong[String(id)]
  if (!st) return 1
  return st.weight ?? 50
}