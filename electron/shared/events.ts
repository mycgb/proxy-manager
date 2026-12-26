/** 实时事件定义（规格 §10）。payload 中禁止携带密码或敏感请求头。 */

export const EventName = {
  PROXY_STATUS: 'proxy:status',
  PROXY_CHECK: 'proxy:check',
  PROXY_SWITCHED: 'proxy:switched',
  ROUTE_CHANGED: 'route:changed',
  BROWSER_STARTED: 'browser:started',
  BROWSER_STOPPED: 'browser:stopped',
  MONITOR_TRAFFIC: 'monitor:traffic',
  MONITOR_LATENCY: 'monitor:latency',
  MONITOR_EXIT_IP: 'monitor:exit-ip',
  MONITOR_WARNING: 'monitor:warning',
  SYSTEM_PROXY_CHANGED: 'system:proxy-changed',
  AUTOMATION_TASK: 'automation:task'
} as const

export type EventNameValue = (typeof EventName)[keyof typeof EventName]

export interface AppEvent<T> {
  eventId: string
  timestamp: string
  instanceId?: string
  data: T
}
