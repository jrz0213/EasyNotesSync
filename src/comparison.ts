import { diagnostic, tr, trf } from './i18n';
import { diffLines } from 'diff';
import { Engine } from './engine';
import { arrayBuffer } from './storage';
import { parsePointer } from './lfs';
import { redact } from './diagnostics';
import { applyDeviceLayout, buttonLabel } from './ui';
import { Platform } from 'obsidian';

export function previewText(bytes: Uint8Array | null): boolean {
  if (!bytes) return true;
  if (parsePointer(bytes) || bytes.length > 1048576 || bytes.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; }
}

export class Comparison {
  private urls: string[] = [];
  private disposed = false;
  private updateDevice = () => {
    applyDeviceLayout(this.parent);
    this.parent.querySelector('[data-eg-compare-mode="columns"]')?.setText(Platform.isPhone ? tr('上下比较') : tr('双栏比较'));
  };
  constructor(private parent: HTMLElement, private engine: Engine, private path: string,
    private previous: Uint8Array | null, private current: Uint8Array | null,
    private labels = ['之前的内容', '当前内容']) {}

  dispose() {
    this.disposed = true;
    this.parent.ownerDocument.defaultView?.removeEventListener('resize', this.updateDevice);
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls = [];
  }

  render() {
    this.parent.empty();
    this.parent.addClass('eg-comparison');
    this.parent.ownerDocument.defaultView?.addEventListener('resize', this.updateDevice);
    const toolbar = this.parent.createDiv({ cls: 'eg-actions eg-comparison-toolbar' });
    const content = this.parent.createDiv();
    const text = previewText(this.previous) && previewText(this.current);
    const parts = text ? diffLines(
      new TextDecoder().decode(this.previous ?? new Uint8Array()),
      new TextDecoder().decode(this.current ?? new Uint8Array()),
      { maxEditLength: 512, timeout: 50 },
    ) : undefined;
    let showingColumns: boolean | undefined;
    const show = (columns: boolean) => {
      if (showingColumns === columns) return;
      showingColumns = columns;
      for (const control of toolbar.querySelectorAll<HTMLButtonElement>('button')) control.setAttribute('aria-pressed', String(control.getAttribute('data-eg-compare-mode') === (columns ? 'columns' : 'unified')));
      for (const url of this.urls) URL.revokeObjectURL(url);
      this.urls = [];
      content.empty();
      if (!text || columns) {
        const sides = content.createDiv({ cls: 'eg-compare' });
        this.side(sides.createDiv(), this.previous, this.labels[0]);
        this.side(sides.createDiv(), this.current, this.labels[1]);
        return;
      }
      content.createEl('p', { text: `${tr(this.labels[0])} → ${tr(this.labels[1])}`, cls: 'eg-muted' });
      if (!parts) {
        content.createEl('p', { text: tr('改动较多，可切换比较模式查看两个版本的原文。') });
        for (const [i, bytes] of [this.previous, this.current].entries()) {
          content.createEl('p', { text: `${tr(this.labels[i])} · ${bytes ? `${(bytes.length / 1024).toFixed(1)} KiB` : tr('此版本中没有该文件')}`, cls: 'eg-muted' });
        }
        return;
      }
      const navigation = content.createDiv({ cls: 'eg-actions' });
      const diff = content.createEl('pre', { cls: 'eg-diff' });
      const hunks: HTMLElement[] = [];
      let index = -1;
      const counter = navigation.createSpan();
      const move = (direction: number) => {
        if (!hunks.length) return;
        if (index < 0 && direction < 0) index = 0;
        index = (index + direction + hunks.length) % hunks.length;
        hunks[index].scrollIntoView({ block: 'nearest' });
        counter.setText(trf`修改 ${index + 1} / ${hunks.length}`);
      };
      const previous = navigation.createEl('button', { text: tr('上一处修改') });
      buttonLabel(previous, '上一处修改');
      previous.addEventListener('click', () => move(-1));
      const next = navigation.createEl('button', { text: tr('下一处修改') });
      buttonLabel(next, '下一处修改');
      next.addEventListener('click', () => move(1));
      let changing = false;
      for (const part of parts) {
        const span = diff.createSpan({ text: part.value, cls: part.added ? 'eg-added' : part.removed ? 'eg-removed' : '' });
        const changed = Boolean(part.added || part.removed);
        if (changed && !changing) hunks.push(span);
        changing = changed;
      }
      previous.disabled = next.disabled = !hunks.length;
      counter.setText(hunks.length ? trf`${hunks.length} 处修改` : tr('内容相同'));
    };
    if (text) {
      const unified = toolbar.createEl('button', { text: tr('逐行差异'), attr: { 'data-eg-compare-mode': 'unified' } });
      unified.addEventListener('click', () => show(false));
      const columns = toolbar.createEl('button', { text: tr('双栏比较'), attr: { 'data-eg-compare-mode': 'columns' } });
      columns.addEventListener('click', () => show(true));
    }
    show(false);
    this.updateDevice();
  }

  private side(parent: HTMLElement, bytes: Uint8Array | null, label: string) {
    parent.createEl('h4', { text: tr(label) });
    if (!bytes) { parent.createEl('p', { text: tr('此版本中没有该文件') }); return; }
    const pointer = parsePointer(bytes);
    parent.createEl('p', { text: `${this.path} · ${((pointer?.size ?? bytes.length) / 1024).toFixed(1)} KB${pointer ? ' · Git LFS' : ''}`, cls: 'eg-muted' });
    const content = parent.createDiv();
    const display = (data: Uint8Array) => {
      if (this.disposed) return;
      content.empty();
      const type = imageType(data);
      if (type) {
        const url = URL.createObjectURL(new Blob([arrayBuffer(data)], { type }));
        this.urls.push(url);
        content.createEl('img', { attr: { src: url, alt: this.path }, cls: 'eg-image-preview' });
      } else content.createEl('pre', { text: previewText(data) ? new TextDecoder().decode(data) : tr('二进制附件') });
    };
    if (pointer) {
      const load = content.createEl('button', { text: tr('下载并预览附件') });
      const error = content.createEl('p', { cls: 'eg-error', attr: { role: 'alert' } });
      error.hidden = true;
      load.addEventListener('click', () => {
        load.disabled = true;
        load.setText(tr('正在下载并校验…')); error.hidden = true;
        void this.engine.attachment(bytes, this.path).then(data => { if (content.isConnected) display(data); }).catch(reason => {
          if (this.disposed || !content.isConnected) return;
          error.hidden = false; error.setText(diagnostic(redact(reason instanceof Error ? reason.message : String(reason)).slice(0, 500)));
          load.disabled = false;
          load.setText(tr('下载失败，点击重试'));
        });
      });
    } else display(bytes);
  }
}

function imageType(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  const prefix = new TextDecoder().decode(bytes.slice(0, 12));
  if (prefix.startsWith('GIF87a') || prefix.startsWith('GIF89a')) return 'image/gif';
  if (prefix.startsWith('RIFF') && prefix.endsWith('WEBP')) return 'image/webp';
  return undefined;
}
