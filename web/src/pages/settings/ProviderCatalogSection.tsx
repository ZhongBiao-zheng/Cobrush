import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { getChatGPTSubscription, type ChatGPTSubscriptionStatus } from '@/api/keys';
import { WebAccountsGroup } from './providers/WebAccounts';
import { ProviderBrandIcon } from '@/components/ProviderBrandIcon';
import { Button } from '@/components/ui/button';
import { AddIcon, CloseIcon, HelpIcon, SearchIcon } from '@/components/ui/icons';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { useScrollFade } from '@/components/ui/scroll-fade';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Hint } from '@/components/ui/tooltip';
import { errorText } from '@/lib/errorText';
import { useImeGuard } from '@/lib/ime';
import {
  MOTION_DURATION,
  MOTION_EASE,
  MOTION_SPRING,
  motionAvailable,
  prefersReducedMotion,
} from '@/lib/motion';
import {
  PROVIDER_PRESETS,
  providerPresetId,
  type ProviderKind,
  type ProviderPreset,
} from './providerPresets';

type ChannelTab = 'all' | Exclude<ProviderKind, 'custom'>;
type CapabilityKey = 'image' | 'video' | 'audio' | 'llm';

const CHANNEL_TABS: readonly { value: ChannelTab; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'official', label: '官方' },
  { value: 'relay', label: '中转' },
  { value: 'local', label: '本机' },
  { value: 'subscription', label: '订阅' },
  { value: 'team', label: '团队网关' },
  { value: 'web', label: '网页账号' },
];

/** 「全部」页签按页签顺序排渠道（官方在前），同渠道内保持预置表顺序。 */
function channelRank(kind: string): number {
  const index = CHANNEL_TABS.findIndex(tab => tab.value === kind);
  return index < 0 ? CHANNEL_TABS.length : index;
}

const CAPABILITY_FILTERS: readonly { value: CapabilityKey; label: string }[] = [
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
  { value: 'audio', label: '音频' },
  { value: 'llm', label: '对话' },
];

/** 订阅探测超过这么久才显示「加载中…」：本机毫秒级返回时不闪一下占位字。 */
const SUBSCRIPTION_LOADING_DELAY_MS = 200;

function baseUrlHostname(url?: string | null): string {
  if (!url) return '';
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function matchesQuery(preset: ProviderPreset, keyword: string): boolean {
  if (!keyword) return true;
  return (
    preset.label.toLowerCase().includes(keyword)
    || preset.id.toLowerCase().includes(keyword)
    || baseUrlHostname(preset.defaultBaseUrl).toLowerCase().includes(keyword)
    || (preset.searchAliases ?? []).some(alias => alias.toLowerCase().includes(keyword))
  );
}

function modalitySummary(preset: ProviderPreset): string {
  // 固定按筛选按钮的顺序显示，不随预置表里的书写顺序变。
  return CAPABILITY_FILTERS
    .filter(cap => preset.modalities.includes(cap.value))
    .map(cap => cap.label)
    .join(' · ');
}

export interface ProviderCatalogSectionProps {
  keys: { provider?: string; base_url?: string | null }[];
  onSelect: (preset: ProviderPreset) => void;
}

export function ProviderCatalogSection({ keys, onSelect }: ProviderCatalogSectionProps) {
  const [query, setQuery] = useState('');
  const [channel, setChannel] = useState<ChannelTab>('all');
  const [narrow, setNarrow] = useState(() => window.matchMedia?.('(width < 40rem)')?.matches ?? false);
  const [capabilities, setCapabilities] = useState<CapabilityKey[]>([]);
  const [subscription, setSubscription] = useState<ChatGPTSubscriptionStatus | null>(null);
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null);
  const [showSubLoading, setShowSubLoading] = useState(false);

  const searchRef = useRef<HTMLInputElement>(null);
  const ime = useImeGuard();
  const scrollFadeRef = useScrollFade<HTMLDivElement>();

  useEffect(() => {
    const media = window.matchMedia?.('(width < 40rem)');
    if (!media) return;
    const update = () => setNarrow(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const configuredIds = useMemo(
    () => new Set(keys.map(key => providerPresetId(key)).filter(id => id !== 'custom')),
    [keys],
  );

  const hasChatGPT = PROVIDER_PRESETS.some(preset => preset.id === 'chatgpt');

  useEffect(() => {
    if (!hasChatGPT) return;
    let active = true;
    setShowSubLoading(false);
    const delay = window.setTimeout(() => {
      if (active) setShowSubLoading(true);
    }, SUBSCRIPTION_LOADING_DELAY_MS);
    void getChatGPTSubscription()
      .then(data => {
        if (active) {
          window.clearTimeout(delay);
          setSubscription(data);
        }
      })
      .catch(error => {
        if (active) {
          window.clearTimeout(delay);
          setSubscriptionError(errorText(error));
        }
      });
    return () => {
      active = false;
      window.clearTimeout(delay);
    };
  }, [hasChatGPT]);

  const keyword = query.trim().toLowerCase();
  const visible = useMemo(
    () => PROVIDER_PRESETS.filter(preset => {
      // 还没接入调用的（未支持 / 待接入）不进目录：加了也不能生成。
      if (preset.id === 'custom' || preset.executable === false) return false;
      if (channel !== 'all' && preset.kind !== channel) return false;
      if (capabilities.length > 0 && !capabilities.some(cap => preset.modalities.includes(cap))) {
        return false;
      }
      return matchesQuery(preset, keyword);
    }).sort((a, b) => channelRank(a.kind) - channelRank(b.kind)),
    [channel, capabilities, keyword],
  );

  const customPreset = PROVIDER_PRESETS.find(preset => preset.id === 'custom');

  const subscriptionText = subscriptionError
    ?? (!subscription
      ? (showSubLoading ? '加载中…' : '')
      : subscription.available
        ? [subscription.email, subscription.plan].filter(Boolean).join(' · ')
        : '请先在 Codex 里用 ChatGPT 登录');

  const reduced = prefersReducedMotion();

  const searchBox = (
    <InputGroup className="h-9">
      <InputGroupAddon><SearchIcon aria-hidden /></InputGroupAddon>
      <InputGroupInput
        ref={searchRef}
        data-catalog-search=""
        aria-label="搜索供应商"
        placeholder="搜索供应商"
        value={query}
        onChange={event => setQuery(event.target.value)}
        {...ime.compositionProps}
        onKeyDown={event => {
          if (event.key !== 'Escape' || ime.isComposing(event) || !query) return;
          event.preventDefault();
          event.stopPropagation();
          setQuery('');
        }}
      />
      <AnimatePresence>
        {query.length > 0 && (
          <InputGroupAddon align="inline-end" className="px-1.5">
            <motion.span
              initial={motionAvailable() ? (reduced ? { opacity: 0 } : { opacity: 0, scale: 0.75 }) : false}
              animate={{ opacity: 1, scale: 1 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.75 }}
              transition={{ duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }}
              className="inline-flex"
            >
              <Button
                variant="ghost"
                size="icon"
                type="button"
                aria-label="清空搜索"
                onClick={() => { setQuery(''); searchRef.current?.focus(); }}
                className="size-6 rounded-sm border-0 text-muted-foreground hover:border-transparent hover:bg-secondary/70 hover:text-foreground hover:backdrop-blur-none"
              >
                <CloseIcon size="sm" aria-hidden />
              </Button>
            </motion.span>
          </InputGroupAddon>
        )}
      </AnimatePresence>
    </InputGroup>
  );

  return (
    <section aria-label="添加供应商" className="flex h-[min(34rem,72dvh)] min-h-0 min-w-0 flex-col gap-2 sm:flex-row sm:gap-4">
      {/* 窄屏渠道排在搜索框上方，键盘方向跟随排列变化。 */}
      <Tabs value={channel} onValueChange={value => setChannel(value as ChannelTab)} orientation={narrow ? 'horizontal' : 'vertical'} className="min-w-0 shrink-0 sm:w-28">
        <TabsList aria-label="渠道" className="h-auto w-full flex-wrap items-stretch gap-0.5 bg-transparent p-0 sm:flex-col sm:flex-nowrap">
          {CHANNEL_TABS.map(tab => (
            <TabsTrigger key={tab.value} value={tab.value} className="h-8 flex-none justify-start px-2.5 font-normal data-[state=active]:bg-secondary">
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col border-border sm:border-l sm:pl-4">
        <div className="flex shrink-0 flex-wrap items-center gap-2 pb-3">
          <div className="min-w-0 basis-full sm:min-w-48 sm:flex-1">{searchBox}</div>
          <ToggleGroup
            type="multiple"
            size="sm"
            variant="outline"
            aria-label="能力筛选"
            value={capabilities}
            onValueChange={values => setCapabilities(values as CapabilityKey[])}
            className="gap-1"
          >
            {CAPABILITY_FILTERS.map(cap => (
              <ToggleGroupItem key={cap.value} value={cap.value} className="px-2.5">
                {cap.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        <div ref={scrollFadeRef} className="scroll-fade-y stable-scroll -mx-1 min-h-0 flex-1 overflow-y-auto px-1 py-1">
          {channel === 'web' ? <WebAccountsGroup onSelect={onSelect} keyword={keyword} capabilities={capabilities} settings /> : visible.length === 0 ? (
            <div className="flex h-full min-h-24 items-center justify-center">
              <p className="content-swap-in text-sm text-muted-foreground">没有匹配的供应商</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {visible.map(preset => {
                const isChatGPT = preset.id === 'chatgpt';
                return (
                  <ProviderTile
                    key={preset.id}
                    preset={preset}
                    added={configuredIds.has(preset.id)}
                    onSelect={onSelect}
                    dot={isChatGPT && (
                      <AnimatePresence>
                        {subscription?.available && (
                          <motion.span
                            key="sub-ok"
                            aria-hidden
                            initial={motionAvailable() ? (reduced ? { opacity: 0 } : { opacity: 0, scale: 0.4 }) : false}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0 }}
                            transition={reduced
                              ? { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }
                              : MOTION_SPRING.pop}
                            className="size-1.5 shrink-0 rounded-full bg-[color:var(--status-done)]"
                          />
                        )}
                      </AnimatePresence>
                    )}
                    detail={isChatGPT
                      ? (subscriptionText && <span key={subscriptionText} className="content-swap-in">{subscriptionText}</span>)
                      : undefined}
                  />
                );
              })}
            </div>
          )}
          {channel === 'all' && <WebAccountsGroup onSelect={onSelect} keyword={keyword} capabilities={capabilities} settings={false} />}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 border-t border-border pt-3">
          <Button
            variant="outline"
            size="sm"
            type="button"
            onClick={() => { if (customPreset) onSelect(customPreset); }}
          >
            <AddIcon size="sm" aria-hidden />
            自定义供应商
          </Button>
          <Hint label="接入任意 OpenAI / Anthropic / Gemini 兼容服务或中转站">
            <span
              tabIndex={0}
              role="img"
              aria-label="接入任意 OpenAI / Anthropic / Gemini 兼容服务或中转站"
              className="inline-flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <HelpIcon size="sm" aria-hidden />
            </span>
          </Hint>
        </div>
      </div>
    </section>
  );
}

/** 目录里的一家供应商：品牌图标、名称与能力同列，「已添加」跟在名称后。网页账号目录共用。 */
export function ProviderTile({ preset, added, onSelect, dot, detail, badge, disabled }: {
  preset: ProviderPreset;
  added: boolean;
  onSelect: (preset: ProviderPreset) => void;
  dot?: ReactNode;
  detail?: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      type="button"
      data-press="none"
      disabled={disabled}
      onClick={() => onSelect(preset)}
      className="group/item flex h-auto w-full items-center justify-start gap-3 rounded-lg border border-transparent bg-transparent px-2.5 py-2 text-left font-normal text-foreground transition-colors duration-150 hover:border-border hover:bg-secondary/50 hover:text-foreground hover:backdrop-blur-none active:bg-secondary/80"
    >
      <span
        aria-hidden
        className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary/40 text-foreground"
      >
        <ProviderBrandIcon
          size="md"
          provider={{ provider: preset.value, base_url: preset.defaultBaseUrl, alias: preset.label, web_site: preset.webSite }}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
          <span className="truncate">{preset.label}</span>
          {dot}
          {badge}
          {added && <span className="shrink-0 text-xs font-normal text-muted-foreground">已添加</span>}
        </span>
        <span className="block min-h-4 truncate text-xs text-muted-foreground">
          {detail ?? modalitySummary(preset)}
        </span>
      </span>
    </Button>
  );
}
