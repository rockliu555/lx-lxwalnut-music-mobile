import settingState from '@/store/setting/state'
import { playerLog } from '@/utils/log'

/*
  Self-healing for the online URL pipeline.

  Failure this guards against: after a few songs every track stops loading and only an app
  restart helps. When the plugin runtime (native QuickJS) or the request bridge stops
  answering, getMusicUrl never settles, every platform fails, and the app keeps retrying
  against a dead runtime forever.

  Only *timeout-like* failures are counted. A successful fetch resets the counter, and the
  runtime is rebuilt at most once a minute, so a healthy plugin is never touched.
*/

const FAILURE_THRESHOLD = 2
const RELOAD_COOLDOWN_MS = 60_000
/*
  After repeated timeouts the source server is either rate limiting us or the connection to
  it is wedged. Every further attempt costs 8-13 seconds, and the failure strategy adds a
  dozen more requests, which makes a rate limit worse. Stop asking for a while instead.
*/
const FETCH_COOLDOWN_MS = 45_000

let cooldownUntil = 0
let lastFailure: { message: string; at: number } | null = null

export const isUrlFetchCoolingDown = (): boolean => Date.now() < cooldownUntil

export const getUrlFetchCooldownLeft = (): number =>
  Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000))

export const getLastUrlFailure = (): { message: string; at: number } | null => lastFailure

export const isTimeoutLike = (failure: { message: string } | null): boolean =>
  !!failure && TIMEOUT_PATTERN.test(failure.message)

let consecutiveTimeouts = 0
let lastReloadAt = 0
let isReloading = false

const TIMEOUT_PATTERN = /timeout|timed out|not ready|init failed|超时/i

const resolveApiId = (source: string): string => {
  const bySource = (settingState.setting['common.apiSourceBySource'] ?? {}) as Record<string, string>
  return bySource[source] || settingState.setting['common.apiSource'] || ''
}

export const noteUrlFetchSuccess = () => {
  if (consecutiveTimeouts === 0) return
  console.log(`URL_HEALTH event=reset previous_timeouts=${consecutiveTimeouts}`)
  consecutiveTimeouts = 0
}

export const noteUrlFetchFailure = (source: string, reason: unknown) => {
  const message = reason instanceof Error ? reason.message : String(reason ?? '')
  lastFailure = { message, at: Date.now() }
  if (!TIMEOUT_PATTERN.test(message)) return

  consecutiveTimeouts++
  console.log(
    `URL_HEALTH event=timeout source=${source} consecutive=${consecutiveTimeouts} reason=${message}`
  )
  playerLog.warn(
    `URL_HEALTH event=timeout source=${source} consecutive=${consecutiveTimeouts} reason=${message}`
  )
  if (consecutiveTimeouts < FAILURE_THRESHOLD) return

  const apiId = resolveApiId(source)
  if (!/^user_api/.test(apiId)) {
    console.log(`URL_HEALTH event=skip reason=builtin_source source=${source} api=${apiId || 'none'}`)
    consecutiveTimeouts = 0
    return
  }
  if (isReloading) return
  const now = Date.now()
  if (now - lastReloadAt < RELOAD_COOLDOWN_MS) {
    console.log(
      `URL_HEALTH event=skip reason=cooldown api=${apiId} wait_ms=${
        RELOAD_COOLDOWN_MS - (now - lastReloadAt)
      }`
    )
    return
  }

  isReloading = true
  lastReloadAt = now
  consecutiveTimeouts = 0
  cooldownUntil = now + FETCH_COOLDOWN_MS
  console.log(
    `URL_HEALTH event=cooldown_start api=${apiId} seconds=${FETCH_COOLDOWN_MS / 1000}`
  )
  playerLog.warn(
    `URL_HEALTH event=cooldown_start api=${apiId} seconds=${FETCH_COOLDOWN_MS / 1000}`
  )
  console.log(`URL_HEALTH event=reload_start api=${apiId} source=${source}`)
  playerLog.warn(`URL_HEALTH event=reload_start api=${apiId} source=${source}`)
  // Dynamic import: keeps this module out of the userApi <-> music import cycle.
  void import('@/core/userApi')
    .then(({ reloadUserApiRuntime }) => reloadUserApiRuntime(apiId))
    .then((ok) => {
      console.log(`URL_HEALTH event=reload_done api=${apiId} ok=${ok}`)
      playerLog.info(`URL_HEALTH event=reload_done api=${apiId} ok=${ok}`)
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      console.log(`URL_HEALTH event=reload_failed api=${apiId} error=${message}`)
      playerLog.error(`URL_HEALTH event=reload_failed api=${apiId} error=${message}`)
    })
    .finally(() => {
      isReloading = false
    })
}
