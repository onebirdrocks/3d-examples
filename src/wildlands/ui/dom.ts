/**
 * UI 层内部的轻量 DOM 工具。
 * 不引入任何外部依赖，所有图标都是内联 SVG。
 */

/** 创建带类名与可选文本的 HTML 元素。 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** 创建 SVG 元素（命名空间固定为 SVG）。 */
export function svgEl(tag: string, attrs: Record<string, string | number> = {}): SVGElement {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag) as SVGElement;
  for (const key of Object.keys(attrs)) node.setAttribute(key, String(attrs[key]));
  return node;
}

/** 清空子节点。 */
export function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

let counter = 0;

/** 生成页面内唯一的 id（用于 SVG defs 引用）。 */
export function uid(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}`;
}

/** 模态框内的可聚焦元素选择器。 */
export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** 在容器内收集所有可聚焦元素。 */
export function focusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (node) => node.offsetParent !== null || node === document.activeElement,
  );
}
