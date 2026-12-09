import { useEffect, useRef, useState, type ComponentType } from 'react';
import { Link, Redirect, useLocation } from 'wouter';
import { AgentIcon, BackIcon, ChevronUpIcon, DeleteIcon, ExternalToolIcon, FolderIcon, HelpIcon, KeyIcon, LibraryIcon, ParamsIcon, PluginIcon, ServerIcon, ShareIcon, UsageIcon, type AppIcon } from '@/components/ui/icons';
import { listKeys, type KeyView } from '@/api/keys';
import { fetchGateway, fetchGatewayProviderMe, type GatewayState } from '@/api/gateway';
import { subscribeGatewayEvents } from '@/api/gatewayEvents';
import { RelayAdminPage, useAdminGateways } from './RelayAdminPage';
import { ProvidersPage } from './ProvidersPage';
import { ProviderDetailPage } from './providers/ProviderDetailPage';
import { GatewayPage } from './GatewayPage';
import { GATEWAY_HINT } from './LanSharingSection';
import { SYNC_HINT } from './TeamLibrariesSection';
import { UsagePage } from './usage/UsagePage';
import { LibrariesPage } from './LibrariesPage';
import { AgentPage } from './AgentPage';
import { PluginsPage } from './PluginsPage';
import { ToolsPage } from './ToolsPage';
import { PreferencesPage } from './PreferencesPage';
import { TrashPage } from './TrashPage';
import { StoragePage } from './StoragePage';
import { shellStorage } from '@/lib/desktopShell';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { SelectionHighlight } from '@/components/ui/selection-highlight';

export const CONSOLE_NAV: {
  group: string;
  /** desktopOnly：只在提供了对应接口的桌面客户端里出现，浏览器与旧外壳里不显示、地址跳回默认页。 */
  items: { path: string; label: string; page: ComponentType; icon: AppIcon; hint?: string; desktopOnly?: boolean }[];
}[] = [
  { group: '模型', items: [
    { path: '/settings/providers', label: '供应商', page: ProvidersPage, icon: KeyIcon },
    { path: '/settings/relay-admin', label: '团队网关管理', page: RelayAdminPage, icon: ServerIcon },
    { path: '/settings/gateway', label: '团队网关', page: GatewayPage, icon: ShareIcon, hint: GATEWAY_HINT },
  ] },
  { group: '观测', items: [{ path: '/settings/usage', label: '用量', page: UsagePage, icon: UsageIcon }] },
  { group: '资源', items: [
    { path: '/settings/libraries', label: '团队库', page: LibrariesPage, icon: LibraryIcon, hint: SYNC_HINT },
    { path: '/settings/trash', label: '回收站', page: TrashPage, icon: DeleteIcon },
    { path: '/settings/storage', label: '存储', page: StoragePage, icon: FolderIcon, desktopOnly: true },
  ] },
  { group: '扩展', items: [
    { path: '/settings/agent', label: 'Agent 连接', page: AgentPage, icon: AgentIcon },
    { path: '/settings/tools', label: '外部工具', page: ToolsPage, icon: ExternalToolIcon },
    { path: '/settings/plugins', label: '插件', page: PluginsPage, icon: PluginIcon },
  ] },
  // 顶栏齿轮叫「设置」，这里叫「通用」并换图标，避免进来后看到两个同名同图标的入口。
  { group: '', items: [{ path: '/settings/preferences', label: '通用', page: PreferencesPage, icon: ParamsIcon }] },
];
/** 地址栏里手改出的坏转义（%E0 一类）不让整页崩掉：原样当 alias，找不到就回列表。 */
function decodeAlias(raw: string) {
  try { return decodeURIComponent(raw); } catch { return raw; }
}

let lastCreativeLocation = '/';
export function rememberCreativeLocation(path: string) {
  if (!path.split('?')[0].startsWith('/settings')) lastCreativeLocation = path;
}

function LocalGatewayStatus() {
  const [state, setState] = useState<GatewayState | null>(null);
  useEffect(() => {
    let sequence = 0;
    const refresh = () => {
      const request = ++sequence;
      void fetchGateway().then(next => {
        if (request === sequence) setState(next);
      }).catch(() => { if (request === sequence) setState(null); });
    };
    refresh();
    const unsubscribe = subscribeGatewayEvents({ onTask: () => {}, onConnect: refresh });
    return () => { sequence++; unsubscribe(); };
  }, []);
  if (!state?.enabled && !state?.config_error) return null;
  return <Hint label={state.config_error ?? state.status.error}><Link href="/settings/gateway"
    className="content-swap-in mt-2 flex min-w-0 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground">
    <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${state.status.running
      ? 'bg-status-done' : state.status.error ? 'bg-destructive' : 'bg-status-pending'}`} />
    {/* 运行时直接写局域网地址：同事配网关就抄这一串。 */}
    <span className="truncate">{state.config_error ? '网关 · 配置损坏'
      : state.status.running && state.status.addresses[0] ? <>网关 <span className="tabular-nums tracking-tighter">{state.status.addresses[0]}:{state.status.port}</span></>
      : state.status.running ? '网关 · 运行中' : state.status.error ? '网关 · 启动失败' : '网关 · 未运行'}</span>
  </Link></Hint>;
}

const CENTERED_CONSOLE_PATHS = new Set(['/settings/preferences', '/settings/storage', '/settings/tools']);
const PREFERENCE_SECTIONS = [
  ['appearance', '外观'], ['general', '常规'], ['network', '连接与排查'], ['updates', '关于'],
] as const;
function PreferenceLinks() {
  const [active, setActive] = useState(() => window.location.hash);
  // 「关于」默认包含以保证首帧展开高度准确，若页内无 #updates 再剔除。
  const [sections, setSections] = useState<readonly (typeof PREFERENCE_SECTIONS)[number][]>(PREFERENCE_SECTIONS);
  // 点锚点跳过去的那段滚动不改高亮（末尾几节矮，滚到底时会落到最后一节）；用户自己滚轮、触摸或按键后恢复跟随。
  const pinned = useRef(false);
  useEffect(() => {
    const update = () => setActive(window.location.hash);
    window.addEventListener('hashchange', update);
    setSections(PREFERENCE_SECTIONS.filter(([id]) => id !== 'updates' || document.getElementById('updates')));
    return () => window.removeEventListener('hashchange', update);
  }, []);
  // 滚动跟随：顶边越过视口上三分之一的最后一节；滚到底时是最后一节。
  useEffect(() => {
    const follow = (event: Event) => {
      if (pinned.current) return;
      const nodes = sections.map(([id]) => document.getElementById(id)).filter((node): node is HTMLElement => node !== null);
      const scroller = event.target instanceof Element ? event.target : document.scrollingElement;
      if (!nodes.length || !scroller?.contains(nodes[0])) return;
      const atBottom = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      const line = window.innerHeight / 3;
      const current = atBottom ? nodes[nodes.length - 1]
        : [...nodes].reverse().find(node => node.getBoundingClientRect().top <= line) ?? nodes[0];
      setActive(`#${current.id}`);
    };
    const release = () => { pinned.current = false; };
    document.addEventListener('scroll', follow, { capture: true, passive: true });
    for (const type of ['wheel', 'touchstart', 'keydown'] as const) window.addEventListener(type, release, { passive: true });
    return () => {
      document.removeEventListener('scroll', follow, { capture: true });
      for (const type of ['wheel', 'touchstart', 'keydown'] as const) window.removeEventListener(type, release);
    };
  }, [sections]);
  const selected = sections.some(([id]) => active === `#${id}`) ? active : '#appearance';
  // 当前子项用左侧竖条 + 文字高亮，不用底色：底色留给父项「通用」，两者不同时铺底。
  return <div aria-label="通用分组" className="flex shrink-0 gap-1 md:mb-1 md:ml-5 md:flex-col md:border-l md:border-border">
    {sections.map(([id, label]) => <a key={id} href={`#${id}`}
      aria-current={selected === `#${id}` ? 'location' : undefined}
      onClick={() => { pinned.current = true; setActive(`#${id}`); }}
      className={`rounded-md px-3 py-2 text-xs whitespace-nowrap transition-colors md:-ml-px md:rounded-l-none md:border-l ${selected === `#${id}`
        ? 'text-foreground max-md:bg-popover md:border-primary' : 'text-muted-foreground hover:text-foreground md:border-transparent'}`}>
      {label}
    </a>)}
  </div>;
}

function GatewayConnection() {
  const [connected, setConnected] = useState<Set<string>>(new Set());
  const [keys, setKeys] = useState<KeyView[]>([]);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void listKeys().then(data => {
        const gateways = data.keys.filter(key => key.provider === 'atelier');
        if (active) setKeys(gateways);
        void Promise.all(gateways.map(async key => (await fetchGatewayProviderMe(key.alias)) ? key.alias : null))
          .then(aliases => { if (active) setConnected(new Set(aliases.filter((alias): alias is string => alias !== null))); });
      }).catch(() => {});
    };
    refresh();
    const unsubscribe = subscribeGatewayEvents({ onTask: () => {}, onConnect: refresh });
    return () => { active = false; unsubscribe(); };
  }, []);
  return <div className="hidden space-y-2 px-3 text-xs text-muted-foreground md:block">
    {keys.map(key => <Hint key={key.alias} label={key.base_url ?? ''}><div className="content-swap-in flex min-w-0 items-center gap-2">
      <span aria-label={connected.has(key.alias) ? '已连接' : '未连接'}
        className={`size-1.5 shrink-0 rounded-full ${connected.has(key.alias)
          ? 'bg-[color:var(--status-done)]' : 'bg-[color:var(--status-pending)]'}`} />
      <span className="truncate font-mono">{key.base_url}</span>
    </div></Hint>)}
  </div>;
}

export function ConsoleLayout() {
  const { aliases: adminAliases } = useAdminGateways();
  const [location] = useLocation();
  const desktop = shellStorage() !== null;
  const nav = CONSOLE_NAV.map(group => ({ ...group, items: group.items.filter(item => desktop || !item.desktopOnly) }));
  // 供应商详情页 /settings/providers/<alias> 是供应商的子页面：侧栏仍高亮「供应商」。
  const detailAlias = location.startsWith('/settings/providers/') ? location.slice('/settings/providers/'.length) : null;
  const current = nav.flatMap(group => group.items).find(item => location === item.path || (detailAlias && item.path === '/settings/providers'));
  const isPreferences = current?.path === '/settings/preferences';
  const [prefsExpanded, setPrefsExpanded] = useState(true);
  const prefsNavRef = useRef<HTMLDivElement>(null);
  // 从其他设置页切回「通用」时自动展开；留在「通用」页时再点一次可手动折叠或重展。
  useEffect(() => {
    if (isPreferences) setPrefsExpanded(true);
  }, [isPreferences]);
  if (!current) return <Redirect to="/settings/providers" replace />;
  const prefsOpen = isPreferences && prefsExpanded;
  const Page = current.page;
  const groupLabel = nav.find(group => group.items.includes(current))?.group;
  const isCenteredPage = !detailAlias && CENTERED_CONSOLE_PATHS.has(current.path);
  return <div className="flex min-h-full min-w-0 flex-col bg-sidebar md:flex-row">
    <aside className="flex min-w-0 shrink-0 flex-col gap-6 border-b border-border p-4 md:sticky md:top-0 md:h-[calc(100dvh-var(--app-top-height,80px))] md:w-[220px] md:border-b-0">
      <Link href={lastCreativeLocation} className="flex items-center gap-2 rounded-md px-3 py-1 text-sm text-muted-foreground hover:text-foreground">
        <BackIcon aria-hidden />返回创作
      </Link>
      {/* 选中底色是一个跟着当前项滑动的独立层（SelectionHighlight 认 aria-current="page"），各项只换文字与图标颜色。 */}
      <nav aria-label="控制台" className="thin-scrollbar relative isolate flex gap-2 overflow-x-auto md:min-h-0 md:flex-1 md:flex-col md:gap-4.5 md:overflow-y-auto">
        <SelectionHighlight className="bg-popover ring-0" />
        {nav.map(group => <div key={group.group} ref={!group.group ? prefsNavRef : undefined} className={group.group ? 'shrink-0' : 'flex shrink-0 gap-1 md:mt-auto md:block'}>
          {group.group && <p className="mb-2 hidden px-3 text-xs text-subtle-foreground md:block">{group.group}</p>}
          <div className="flex gap-1 md:flex-col">
            {/* 桌面端「通用」锚定在下方，点击后子项列表从上方动态长出；再点一次可手动收起。移动端横排时子项顺排在右侧。 */}
            {!group.group && (
              <Collapse
                open={prefsOpen}
                className="shrink-0 max-md:order-2"
                onFocusEscape={() => prefsNavRef.current?.querySelector<HTMLAnchorElement>('a[href="/settings/preferences"]')?.focus()}
              >
                <PreferenceLinks />
              </Collapse>
            )}
            {group.items.map(item => {
              const isPrefsItem = item.path === '/settings/preferences';
              const link = <Link key={item.path} href={item.path}
                aria-current={current.path === item.path ? 'page' : undefined}
                aria-expanded={isPrefsItem ? prefsOpen : undefined}
                onClick={isPrefsItem ? (event) => {
                  if (isPreferences) {
                    event.preventDefault();
                    setPrefsExpanded(open => !open);
                  } else {
                    setPrefsExpanded(true);
                  }
                } : undefined}
                className={`flex h-[34px] shrink-0 items-center gap-2 whitespace-nowrap rounded-md px-3 text-sm font-medium transition-colors ${
                  current.path === item.path ? 'text-foreground'
                    : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'}`}>
                <span className={`flex size-6 shrink-0 items-center justify-center rounded-sm transition-colors ${current.path === item.path ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}>
                  <item.icon size="sm" aria-hidden />
                </span>
                <span>{item.label}</span>
                {isPrefsItem && (
                  <ChevronUpIcon
                    size="sm"
                    aria-hidden
                    className={`ml-auto hidden text-muted-foreground transition-transform duration-200 md:block ${prefsOpen ? 'rotate-180' : ''}`}
                  />
                )}
              </Link>;
              // 团队网关管理要等身份查回来才知道显不显示：展开着长出来，不把下面的项一下顶开。
              return item.path === '/settings/relay-admin'
                ? <Collapse key={item.path} open={adminAliases.length > 0} appear className="shrink-0">{link}</Collapse>
                : link;
            })}
          </div>
          {/* 通用锚在下方，网关状态压在左下角。 */}
          {!group.group && <><GatewayConnection /><LocalGatewayStatus /></>}
        </div>)}
      </nav>
    </aside>
    <main className="console-panel m-2 min-w-0 flex-1 rounded-2xl border border-border bg-panel p-4 md:p-6">
      {/* 换页时正文 150ms 淡入；侧栏的选中滑块交代方向，正文不位移。单列设置页统一 760px 居中，与标题左缘对齐。 */}
      <div key={location} className={`content-swap-in space-y-6 ${isCenteredPage ? 'mx-auto w-full max-w-[760px] md:py-2' : ''}`}>
      {current.path !== '/settings/providers' && <div aria-label="面包屑" className="flex items-center gap-1.5 text-sm">
        {groupLabel && <span className="text-subtle-foreground">{groupLabel} /</span>}
        <h1 className="text-sm font-semibold">{current.label}</h1>
        {current.hint && <Hint label={current.hint}><Button variant="bare" type="button" aria-label={current.hint}
          className="text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          <HelpIcon size="sm" aria-hidden />
        </Button></Hint>}
      </div>}
      {detailAlias ? <ProviderDetailPage alias={decodeAlias(detailAlias)} /> : <Page />}
      </div>
    </main>
  </div>;
}
