/**
 * `doctor` downlink (F29/M2 self-check, RELAY.md §6).
 *
 * No target repository: the relay just proves that the whole chain works
 * (dispatch → OD in/out → workflow). The result is stored in
 * `config.relay.lastSelfCheck` so the settings screen can show it (F06).
 */

import * as path from 'node:path'
import type { SelfCheckResult } from '../../types'
import { odOutPath } from '../../protocol'
import { readJsonStrict } from '../../util/json'
import type { ApplyOutcome, KindContext, ResultPackage, TaskPlan } from '../types'
import type { TaskRecord } from '../../types'
import { attachOdToken, buildManifest } from './common'

interface DoctorPayload {
  ok?: boolean
  /** relay/relay/kinds/doctor.mjs writes these two (canonical field names). */
  relay_version?: number | string | null
  manifest_schema?: number | null
  /** Defensive fallbacks for older/newer relay payloads. */
  version?: number | string | null
  schema?: number | null
  message?: string | null
}

export async function prepareDoctor(ctx: KindContext, task: TaskRecord): Promise<TaskPlan> {
  const manifest = buildManifest(ctx, {
    txn: task.id,
    kind: 'doctor',
    target: null,
    base: null,
    depth: null,
    credential: null,
    odIn: null,
    odOut: odOutPath(task.id),
    author: null,
    options: {}
  })
  await attachOdToken(ctx, manifest)
  return { manifest, packagePath: null, odIn: null, odOut: odOutPath(task.id), base: null, targetSha: null }
}

function durationMsOf(startedAt: string, finishedAt: string | null): number {
  const start = Date.parse(startedAt)
  const end = finishedAt ? Date.parse(finishedAt) : NaN
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0
  return Math.max(0, end - start)
}

export async function applyDoctor(ctx: KindContext, task: TaskRecord, result: ResultPackage): Promise<ApplyOutcome> {
  const status = result.status
  if (!status) {
    return { state: 'invalid', error: { class: 'package_corrupt', message: '自检结果包缺少 status.json。', action: 'retry' } }
  }

  const payloadPath = path.join(result.resultDir, 'payload', 'doctor.json')
  const payload = (await readJsonStrict<DoctorPayload>(payloadPath)) ?? {}

  // The relay writes `relay_version` / `manifest_schema`; accept the short
  // names too so a payload from either side of the version skew still works.
  const versionRaw = payload.relay_version ?? payload.version
  const schemaRaw =
    typeof payload.manifest_schema === 'number'
      ? payload.manifest_schema
      : typeof payload.schema === 'number'
        ? payload.schema
        : null

  const selfCheck: SelfCheckResult = {
    at: ctx.clock.now(),
    ok: status.ok === true,
    version: versionRaw !== undefined && versionRaw !== null ? String(versionRaw) : null,
    schema: schemaRaw,
    message: status.message ?? payload.message ?? null,
    durationMs: durationMsOf(status.started_at, status.finished_at)
  }

  try {
    await ctx.deps.selfcheckSink?.(selfCheck)
  } catch (error) {
    ctx.logger.warn('engine', '自检结果写入回调失败', { error: error instanceof Error ? error.message : String(error) })
  }
  try {
    await ctx.deps.configStore.update({ relay: { lastSelfCheck: selfCheck } })
  } catch (error) {
    ctx.logger.warn('engine', '自检结果写入配置失败', { error: error instanceof Error ? error.message : String(error) })
  }

  return {
    state: 'done',
    note: selfCheck.ok ? '自检通过。' : '自检未通过，请查看诊断日志。'
  }
}
