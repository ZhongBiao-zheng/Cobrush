/**
 * 提示词输入框真正发出一次提交时，从编辑器冒泡一个 DOM 事件。
 * 只给界面上的旁观者用（首页小球笑一下表示收到）；提交本身仍走各自的 onSubmit，不依赖这个事件。
 */
export const PROMPT_SUBMITTED_EVENT = 'cobrush:prompt-submitted';

export function announcePromptSubmitted(from: Element | null) {
  from?.dispatchEvent(new CustomEvent(PROMPT_SUBMITTED_EVENT, { bubbles: true }));
}
