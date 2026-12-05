import { language, tr, trf } from './i18n';
import { Modal, Notice, Setting, type App } from 'obsidian';
import { buttonLabel } from './ui';
import { channelNames, presetRules, ruleSizeCondition, validateRule, type Channel, type StorageRule } from './routing';

function displayRuleName(rule: StorageRule) {
  const preset = presetRules().find(item => item.id === rule.id && item.name === rule.name);
  return preset ? tr(rule.name) : rule.name;
}
function displayRuleSize(rule: StorageRule) {
  const condition = ruleSizeCondition(rule);
  if (!condition) return tr('不限大小');
  const [minimum, maximum] = condition.slice(1, -1).split(',');
  if (minimum && minimum === maximum) return `= ${minimum} MiB`;
  const bounds = [];
  if (minimum) bounds.push(`${condition.startsWith('[') ? '≥' : '>'} ${minimum}`);
  if (maximum) bounds.push(`${condition.endsWith(']') ? '≤' : '<'} ${maximum}`);
  return `${bounds.join(', ')} MiB`;
}

function action(parent: HTMLElement, label: string, run: (focused: boolean) => Promise<void>, disabled = false) {
  const button = parent.createEl('button'); buttonLabel(button, label); button.disabled = disabled;
  button.addEventListener('click', () => {
    const focused = button.ownerDocument.activeElement === button;
    button.disabled = true;
    void run(focused).catch(error => new Notice(tr((error as Error).message))).finally(() => { button.disabled = disabled; });
  });
  return button;
}

function hasControlFocus(control: HTMLElement, active: Element | null) {
  // Obsidian moves focus between the toggle label and its native checkbox.
  return !!active && (control.contains(active)
    || control.dataset.egRuleControl === 'toggle' && active.matches('input[type="checkbox"]')
      && control.closest('.setting-item')?.contains(active));
}

interface Options {
  app: App; rules: StorageRule[] | undefined; threshold: number; locked: () => boolean;
  cloudReady?: boolean;
  mobileNoLfs?: boolean;
  transferSettings?: (root: HTMLElement) => void;
  save: (rules: StorageRule[], previous: StorageRule[] | undefined) => Promise<void>;
  preview: (signal?: AbortSignal) => Promise<{ path: string; size: number; channel: string; rule: string; ruleId?: string; tracked: boolean }[]>;
}
export function renderRouting(parent: HTMLElement, options: Options) {
  const root = parent.createDiv({ cls: 'eg-routing' });
  root.createEl('h3', { text: tr('存储规则') });
  if (options.transferSettings) {
    const transfers = root.createEl('details', { cls: 'eg-help eg-transfer-settings' });
    transfers.createEl('summary', { text: tr('传输与校验') });
    options.transferSettings(transfers);
  }
  root.createEl('p', { text: tr('网盘、手动、忽略和未匹配规则的文件会加入 Git 忽略。'), cls: 'eg-muted' });
  root.createEl('p', { text: tr('空文件夹不会同步；放入文件后才会同步目录。'), cls: 'eg-muted' });
  const cloudNotice = root.createEl('p', { text: tr('走网盘的文件会留在本机，等待连接可同步的网盘。'), cls: 'eg-muted' });
  const list = root.createDiv({ cls: 'eg-rule-list' });
  const guide = root.createEl('details', { cls: 'eg-help eg-rule-help' });
  const draw = () => {
    list.empty();
    cloudNotice.hidden = !!options.cloudReady || !options.rules?.some(rule => rule.enabled && rule.channel === 'cloud');
    guide.hidden = !options.rules;
    if (!options.rules) {
      action(list, '启用规则', async () => {
        const rules = presetRules(options.threshold);
        await options.save(rules, options.rules); options.rules = rules; draw();
      });
      return;
    }
    let saving = false;
    const controls: Array<(disabled: boolean) => void> = [];
    const ruleAction: typeof action = (parent, label, run, disabled = false) => {
      const button = action(parent, label, run, disabled);
      controls.push(busy => { button.disabled = busy || disabled; });
      return button;
    };
    const commit = async (rules: StorageRule[], focus?: { source: HTMLElement; ruleId: string; control: string }) => {
      if (options.locked()) throw new Error('请在同步完成后修改规则');
      if (saving) throw new Error('规则已经变化，请重新打开设置');
      saving = true;
      controls.forEach(control => control(true));
      try {
        await options.save(rules, options.rules);
        options.rules = rules;
      } finally {
        saving = false;
        controls.forEach(control => control(false));
      }
      const doc = list.ownerDocument;
      const active = doc.activeElement;
      const restoreFocus = focus && list.isConnected && (hasControlFocus(focus.source, active) || active?.contains(list));
      draw();
      if (restoreFocus) {
        const row = [...list.children].find(item => (item as HTMLElement).dataset.egRuleId === focus.ruleId);
        const control = row?.querySelector<HTMLElement>(`[data-eg-rule-control="${focus.control}"]:not(:disabled)`)
          ?? row?.querySelector<HTMLElement>('[data-eg-rule-control="toggle"]');
        control?.focus({ preventScroll: true });
      }
    };
    const edit = (original?: StorageRule) => {
      const draft: StorageRule = original ? { ...original, sizeCondition: ruleSizeCondition(original) }
        : { id: crypto.randomUUID(), name: tr('新规则'), pattern: '', sizeCondition: '', channel: 'git', enabled: true };
      const legacyLfs = options.mobileNoLfs && draft.channel === 'lfs';
      if (legacyLfs) draft.channel = 'ignore';
      delete draft.minimumMB; delete draft.maximumMB;
      const modal = new Modal(options.app); modal.titleEl.setText(original ? tr('编辑规则') : tr('添加规则'));
      modal.modalEl.addClass('easy-github', 'eg-modal', 'eg-rule-editor');
      if (legacyLfs) modal.contentEl.createEl('p', { text: tr('此设备不支持 LFS。保存此规则将使用所选的新位置。'), cls: 'eg-muted' });
      new Setting(modal.contentEl).setName(tr('名称')).addText(text => text.setValue(original ? displayRuleName(original) : draft.name).onChange(value => { draft.name = value; }));
      new Setting(modal.contentEl).setName(tr('规则')).setDesc(tr('每行一条 Glob，匹配任意一行。留空为全部。'))
        .addTextArea(text => {
          text.setValue(draft.pattern).onChange(value => { draft.pattern = value; });
          text.inputEl.rows = 3; text.inputEl.placeholder = language() === 'en' ? '**/*.mp4\nVideos/**' : '**/*.mp4\n视频/**';
          text.inputEl.setAttribute('aria-label', tr('匹配规则'));
          action(text.inputEl.parentElement!, '添加匹配行', async () => {
            text.inputEl.value += '\n'; draft.pattern = text.inputEl.value;
            text.inputEl.focus(); text.inputEl.setSelectionRange(draft.pattern.length, draft.pattern.length);
          });
        });
      new Setting(modal.contentEl).setName(tr('大小（MiB）')).addText(text => {
        text.setValue(draft.sizeCondition!).setPlaceholder(tr('(20,80) · 留空不限')).onChange(value => { draft.sizeCondition = value; });
        text.inputEl.setAttribute('aria-label', tr('大小条件'));
      });
      new Setting(modal.contentEl).setName(tr('存入位置')).addDropdown(dropdown => {
        for (const [channel, label] of Object.entries(channelNames)) if (!(options.mobileNoLfs && channel === 'lfs')) dropdown.addOption(channel, tr(label));
        dropdown.selectEl.setAttribute('aria-label', tr('存入位置'));
        dropdown.setValue(draft.channel).onChange(value => { draft.channel = value as Channel; });
      });
      const error = modal.contentEl.createEl('p', { cls: 'eg-error', attr: { role: 'alert' } });
      error.hidden = true;
      action(modal.contentEl, '保存规则', async () => {
        try {
          validateRule(draft);
          draft.sizeCondition = ruleSizeCondition(draft);
          const rules = [...options.rules!]; const index = rules.findIndex(rule => rule.id === draft.id);
          if (index < 0) {
            const firstRouting = rules.findIndex(rule => rule.channel !== 'ignore');
            rules.splice(firstRouting < 0 ? rules.length : firstRouting, 0, draft);
          } else rules[index] = draft;
          await commit(rules); modal.close();
        } catch (cause) { error.hidden = false; error.setText(tr((cause as Error).message)); }
      });
      modal.open();
    };
    options.rules.forEach((rule, index) => {
      const matchCount = rule.pattern.split(/\r\n?|\n/).filter(line => line.trim()).length;
      const matches = matchCount ? trf`${matchCount} 条匹配` : tr('全部文件');
      const row = new Setting(list).setName(displayRuleName(rule)).setDesc(`${tr(channelNames[rule.channel])} · ${displayRuleSize(rule)} · ${matches}`);
      row.settingEl.dataset.egRuleId = rule.id;
      row.addToggle(toggle => {
        const source = toggle.toggleEl;
        source.dataset.egRuleControl = 'toggle';
        controls.push(disabled => toggle.setDisabled(disabled));
        toggle.setValue(rule.enabled).onChange(async enabled => {
          const focus = hasControlFocus(source, source.ownerDocument.activeElement)
            ? { source, ruleId: rule.id, control: 'toggle' } : undefined;
          try { await commit(options.rules!.map(item => item.id === rule.id ? { ...item, enabled } : item), focus); }
          catch (error) { new Notice(tr((error as Error).message)); toggle.setValue(rule.enabled); }
        });
      });
      ruleAction(row.controlEl, '编辑规则', async () => edit(rule));
      for (const [offset, label] of [[-1, '上移规则'], [1, '下移规则']] as const) {
        const control = String(offset);
        const source = ruleAction(row.controlEl, label, async focused => {
          const rules = [...options.rules!];
          [rules[index], rules[index + offset]] = [rules[index + offset], rules[index]];
          await commit(rules, focused ? { source, ruleId: rule.id, control } : undefined);
        }, index + offset < 0 || index + offset >= options.rules!.length);
        source.dataset.egRuleControl = control;
      }
      ruleAction(row.controlEl, '更多规则操作', async () => {
        const modal = new Modal(options.app); modal.titleEl.setText(displayRuleName(rule));
        action(modal.contentEl, '删除规则', async () => { await commit(options.rules!.filter(item => item.id !== rule.id)); modal.close(); }); modal.open();
      });
    });
    const toolbar = list.createDiv({ cls: 'eg-actions' });
    ruleAction(toolbar, '添加规则', async () => edit());
    ruleAction(toolbar, '预览规则', async () => {
      const controller = new AbortController();
      const modal = new Modal(options.app); modal.titleEl.setText(tr('规则预览'));
      modal.onClose = () => controller.abort(); modal.open();
      modal.contentEl.setText(tr('正在扫描…'));
      try {
        const rows = await options.preview(controller.signal);
        if (controller.signal.aborted) return;
        modal.contentEl.empty();
        modal.contentEl.createEl('p', { text: trf`${rows.length} 个文件，显示前 200 个。已跟踪文件会在同步时迁移。` });
        for (const row of rows.slice(0, 200)) {
          const rule = options.rules?.find(item => item.id === row.ruleId && item.name === row.rule);
          modal.contentEl.createEl('p', {
            text: `${row.path} · ${tr(channelNames[row.channel as Channel])} · ${rule ? displayRuleName(rule) : tr(row.rule)}${row.tracked ? ' · ' + tr('已跟踪') : ''}`,
          });
        }
      } catch (error) { if (!controller.signal.aborted) modal.contentEl.setText(tr((error as Error).message)); }
    });
  };
  guide.createEl('summary', { text: tr('Glob 匹配说明') });
  guide.createEl('p', { text: tr('按笔记库内的完整文件路径匹配，不区分大小写。每行一条 Glob，任意一行匹配即可；留空匹配全部文件。') });
  guide.createEl('p', { text: tr('规则按顺序检查，使用第一条同时满足路径和大小条件的规则。') });
  for (const [pattern, description] of [
    ['**/*.{mp3,mp4}', '匹配任意文件夹中的 MP3 或 MP4 文件'],
    ['**/.*', '匹配任意层级以点开头的文件'],
    ['**/.*/**', '匹配任意层级以点开头的文件夹中的文件'],
    [language() === 'en' ? 'Videos/**' : '视频/**', '匹配根目录“视频”文件夹内的文件'],
  ]) {
    const row = guide.createEl('p'); row.createEl('code', { text: pattern });
    row.createSpan({ text: ` — ${tr(description)}` });
  }
  guide.createEl('p', { text: tr('* 匹配单层名称，** 匹配多层路径，? 匹配一个字符，{a,b} 匹配多个选项。') });
  draw();
}
