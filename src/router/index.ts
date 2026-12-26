import { createRouter, createWebHashHistory } from 'vue-router'

export interface NavItem {
  path: string
  label: string
  icon: string
  group: string
}

export const navItems: NavItem[] = [
  { path: '/', label: '仪表盘', icon: '◈', group: '总览' },
  { path: '/proxies', label: '代理管理', icon: '⬡', group: '代理' },
  { path: '/browsers', label: '浏览器管理', icon: '▣', group: '路由与实例' },
  { path: '/system-proxy', label: '系统代理', icon: '⌘', group: '路由与实例' },
  { path: '/monitor', label: '监控中心', icon: '◴', group: '可观测' },
  { path: '/logs', label: '事件日志', icon: '≡', group: '可观测' },
  { path: '/automation', label: '自动化', icon: '⟳', group: '可观测' },
  { path: '/settings', label: '设置', icon: '⚙', group: '系统' },
  { path: '/about', label: '关于', icon: 'ⓘ', group: '系统' }
]

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', component: () => import('../pages/Dashboard/index.vue') },
    { path: '/proxies', component: () => import('../pages/ProxyList/index.vue') },
    // 代理来源页面已隐藏：内置默认来源自动同步，不暴露配置入口
    { path: '/sources', redirect: '/proxies' },
    { path: '/browsers', component: () => import('../pages/BrowserManager/index.vue') },
    { path: '/system-proxy', component: () => import('../pages/SystemProxy/index.vue') },
    { path: '/monitor', component: () => import('../pages/Monitor/index.vue') },
    { path: '/logs', component: () => import('../pages/Logs/index.vue') },
    { path: '/automation', component: () => import('../pages/Automation/index.vue') },
    { path: '/settings', component: () => import('../pages/Settings/index.vue') },
    { path: '/about', component: () => import('../pages/About/index.vue') },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ]
})

export default router
