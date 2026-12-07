import { BUILD_WRITE_ELEMENT_VALUE_FUNCTION } from './browser-script-policy'

/** 只在 guest 主文档的隔离世界，以已解析字段为 this 同步执行；不接收脚本或选择器。 */
export const FILL_STANDARD_FORM = `function (text) {
  const field = this;
  const fail = error => ({ error });
  const searchField = () => (field instanceof HTMLInputElement && ['search','text'].includes(field.type) || field instanceof HTMLTextAreaElement)
    && (field.type === 'search' || field.inputMode === 'search' || field.getAttribute('role') === 'searchbox' || !!field.closest('form[role=search],search'));
  if (searchField()) {
    const form = field.form;
    const name = field.name;
    const inspect = () => {
      if (!(form instanceof HTMLFormElement) || !form.isConnected || field.form !== form || field.getRootNode() !== document || !field.isConnected
        || !searchField() || !name?.trim() || field.name !== name || field.readOnly || field.matches(':disabled') || field.closest('[inert],[aria-hidden=true],[aria-disabled=true]')
        || !field.checkVisibility({visibilityProperty:true,opacityProperty:true}) || !field.getClientRects().length) return fail('搜索字段不可用或归属不明。');
      const method = form.getAttribute('method') || 'get';
      const target = form.getAttribute('target') || document.querySelector('base[target]')?.target || '_self';
      const rawAction = form.getAttribute('action');
      const action = URL.parse(rawAction || document.URL, document.baseURI);
      if (method.toLowerCase() !== 'get' || target.toLowerCase() !== '_self' || !action || !['http:','https:'].includes(action.protocol)
        || action.origin !== location.origin || action.username || action.password) return fail('搜索表单必须在当前标签使用同源 GET。');
      const controls = [...document.querySelectorAll('button,input,textarea')].filter(el => el.form === form);
      const buttons = controls.filter(el => ['submit','image'].includes(el.type));
      if (buttons.length > 1 || buttons.some(el => el.type === 'image' || el.matches(':disabled') || el.matches('[formaction],[formmethod],[formtarget],[formenctype],[formnovalidate]'))
        || controls.some(el => el !== field && (el.name === name || (el.name && !el.matches(':disabled') && ['text','search','textarea'].includes(el.type))))) return fail('搜索表单有多个选择或提交覆盖，请用 submitRef 明确选择。');
      return { action: action.href, button: buttons[0] };
    };
    const before = inspect(); if (before.error) return before;
    (${BUILD_WRITE_ELEMENT_VALUE_FUNCTION}).call(field, text);
    const after = inspect(); if (after.error) return after;
    if (after.action !== before.action || after.button !== before.button || field.value !== text) return fail('搜索字段或提交目标已变化，未提交。');
    // 唯一具名提交器属于正常 GET 参数（例如 search=），不是路由覆盖；保留它而不模拟按键或点击。
    if (after.button?.name) HTMLFormElement.prototype.requestSubmit.call(form, after.button);
    else HTMLFormElement.prototype.requestSubmit.call(form);
    return { dispatched: true };
  }
  const eligible = () => field instanceof HTMLInputElement && ['text','search','url','tel','email'].includes(field.type)
    && field.isConnected && field.getRootNode() === document && !field.readOnly && !field.matches(':disabled')
    && !field.closest('[role=combobox],[role=listbox],[contenteditable]:not([contenteditable=false]),[inert]')
    && !field.matches('[list],[aria-autocomplete],[aria-controls],[aria-haspopup]');
  if (!eligible() || !(field.form instanceof HTMLFormElement)) return fail('仅支持标准表单的普通单行字段。');
  const form = field.form;
  const resolve = () => {
    if (!eligible() || field.form !== form || !form.isConnected) return fail('原字段或表单已变化。');
    const candidates = [...document.querySelectorAll('button,input')].filter(el => el.form === form && ['submit','image'].includes(el.type));
    if (candidates.length > 1) return fail('表单有多个提交按钮，请明确选择。');
    const button = candidates[0];
    if (button && (button.type === 'image' || button.matches(':disabled') || button.closest('[inert],[aria-disabled=true]') || !button.checkVisibility({visibilityProperty:true,opacityProperty:true}))) return fail('默认提交按钮不可用。');
    if (!button && [...document.querySelectorAll('input,textarea')].some(el => el !== field && el.form === form && !['hidden','button','reset','checkbox','radio'].includes(el.type))) return fail('表单没有明确的默认提交动作。');
    return { button };
  };
  const before = resolve(); if (before.error) return before;
  (${BUILD_WRITE_ELEMENT_VALUE_FUNCTION}).call(field, text);
  const after = resolve(); if (after.error) return after;
  if (field.value !== text || after.button !== before.button) return fail('字段值或提交目标已变化，未提交。');
  if (after.button) HTMLElement.prototype.click.call(after.button);
  else HTMLFormElement.prototype.requestSubmit.call(form);
  return { dispatched: true };
}`

/** 两个远端对象来自同一次观察；只激活指定的原生按钮，不查找替代控件。 */
export const FILL_AND_CLICK_FORM_BUTTON = `function (text, button) {
  const field = this;
  const connected = el => el.isConnected && el.getRootNode() === document;
  const usable = el => connected(el) && !el.matches(':disabled') && !el.closest('[inert],[aria-disabled=true],[aria-hidden=true]')
    && el.checkVisibility({visibilityProperty:true,opacityProperty:true}) && el.getClientRects().length > 0;
  const fieldOK = () => ((field instanceof HTMLInputElement && ['text','search'].includes(field.type)) || field instanceof HTMLTextAreaElement)
    && usable(field) && !field.readOnly;
  const buttonOK = () => (button instanceof HTMLButtonElement || button instanceof HTMLInputElement)
    && ['button','submit'].includes(button.type) && usable(button);
  if (!fieldOK() || !buttonOK() || !(field.form instanceof HTMLFormElement) || field.form !== button.form)
    return {error:'字段与按钮必须是同一表单中可用且可见的原生控件。'};
  const form = field.form;
  (${BUILD_WRITE_ELEMENT_VALUE_FUNCTION}).call(field, text);
  if (!fieldOK() || !buttonOK() || field.form !== form || button.form !== form || field.value !== text)
    return {error:'原字段、值、按钮或表单已变化，未点击。'};
  HTMLElement.prototype.click.call(button);
  return {dispatched:true};
}`
