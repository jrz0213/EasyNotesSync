import { Platform, setIcon } from 'obsidian';
import { tr } from './i18n';

export function applyDeviceLayout(element: HTMLElement) {
  element.classList.toggle('eg-touch', Platform.isMobile);
  element.classList.toggle('eg-phone', Platform.isPhone);
  element.classList.toggle('eg-tablet', Platform.isTablet);
}

const icons: Record<string, string> = {
  传输: 'arrow-up-down', 传输列表: 'arrow-up-down', 暂停传输: 'pause', 继续传输: 'play',
  '登录 OneDrive': 'log-in', '检查 OneDrive 连接': 'plug', '断开 OneDrive': 'unplug', 微软配置说明: 'external-link', 复制登录码: 'copy', 打开微软登录: 'external-link',
  添加匹配行: 'plus',
  日志: 'scroll-text', 刷新: 'refresh-cw', 授权码登录: 'key-round', 登录: 'log-in',
  更多规则操作: 'ellipsis',
  连接夸克: 'plug', 完成授权: 'check', 选择网盘目录: 'folder-open', 断开网盘: 'unplug',
  导出配置: 'upload', 导入配置: 'download', 复制插件包路径: 'copy',
  创建文件夹: 'folder-plus', 上一级: 'arrow-up', 启用规则: 'list-filter', 保存规则: 'check', 保存处理结果: 'check',
  上传列表: 'upload', 编辑规则: 'pencil', 删除规则: 'trash-2', 上移规则: 'chevron-up', 下移规则: 'chevron-down', 添加规则: 'plus', 预览规则: 'eye',
  同步: 'refresh-cw', 历史: 'history', 冲突: 'git-merge', 设置: 'settings',
  保存并同步: 'refresh-cw', 仅保存到本地历史: 'save', 检查远程更新: 'cloud-download',
  '忽略所在文件夹…': 'folder-x', 检查连接与设置: 'plug',
  查看内容: 'file-diff', 文件历史: 'history', '忽略…': 'eye-off', 重试同步: 'rotate-cw',
  继续同步: 'play', 返回文件列表: 'arrow-left', 返回历史列表: 'arrow-left',
  同步记录: 'list-checks', 调整自动同步: 'clock', 连接与仓库: 'plug', 自动同步: 'clock',
  文件与附件: 'files', 密钥管理: 'key-round', 高级选项: 'sliders-horizontal',
  返回设置: 'chevron-left', 返回冲突列表: 'arrow-left', 上一处修改: 'chevron-up', 下一处修改: 'chevron-down',
  检查并连接仓库: 'plug', 查看平台连接说明: 'external-link', 打开令牌创建页面: 'external-link', '查看 GitLab 授权说明': 'external-link',
 '打开 GitHub 创建访问令牌': 'external-link',
  检查并连接: 'plug', 列出我的仓库: 'list', 连接这个仓库: 'plug', 创建并连接: 'plus',
  生成公钥和私钥: 'key-round', 复制公钥: 'copy', 导出公钥: 'download',
  复制诊断信息: 'copy', 预览实际匹配结果: 'eye', 添加排除规则: 'plus', 移除规则: 'x',
};

const tools: Record<string, string> = {
  添加匹配行: '添加一行',
  日志: '日志', 刷新: '刷新',
  更多规则操作: '更多',
  编辑规则: '编辑', 删除规则: '删除', 上移规则: '上移', 下移规则: '下移',
  查看内容: '比较', 文件历史: '历史', '忽略…': '忽略', '忽略所在文件夹…': '目录',
  检查远程更新: '检查', 调整自动同步: '定时', 同步记录: '记录',
  返回文件列表: '返回', 返回历史列表: '返回', 检查连接与设置: '连接',
  上一处修改: '上一处', 下一处修改: '下一处',
  查看平台连接说明: '帮助', 复制公钥: '复制', 导出公钥: '导出', 复制诊断信息: '诊断', 移除规则: '移除',
};
const shortLabels: Record<string, string> = {
  传输列表: '传输', 暂停传输: '暂停', 继续传输: '继续',
  '登录 OneDrive': '登录', '检查 OneDrive 连接': '检查', '断开 OneDrive': '断开',
  授权码登录: '授权码',
  选择网盘目录: '目录', 复制插件包路径: '复制路径',
  上传列表: '上传', 添加规则: '添加', 预览规则: '预览',
  保存并同步: '同步', 仅保存到本地历史: '保存', 重试同步: '重试',
  '打开 GitHub 创建访问令牌': '获取令牌', 检查并连接: '连接', 检查并连接仓库: '连接',
  列出我的仓库: '浏览仓库', 连接这个仓库: '连接', 创建并连接: '创建',
  生成公钥和私钥: '生成密钥', 添加排除规则: '添加', 预览实际匹配结果: '预览',
  断开此设备的授权: '断开授权', 复制或导出私钥: '导出私钥', '添加公钥到 GitHub': '上传公钥',
};
export function buttonLabel(button: HTMLElement, label: string, literal = false) {
  button.empty();
  if (literal) {
    button.setAttribute('aria-label', label); button.setAttribute('title', label);
    button.classList.remove('eg-tool-button', 'eg-short-button', 'clickable-icon'); button.removeAttribute('data-eg-short-label');
    button.createSpan({ text: label, cls: 'eg-button-label' });
    return;
  }
  button.setAttribute('aria-label', tr(label));
  button.setAttribute('title', tr(label));
  const icon = icons[label.split(' · ')[0]];
  const tool = !!tools[label] && !!icon;
  const short = tools[label] ?? shortLabels[label];
  button.classList.toggle('eg-tool-button', tool);
  // Use Obsidian's theme-aware icon-button treatment for compact actions.
  button.classList.toggle('clickable-icon', tool);
  button.classList.toggle('eg-short-button', !tool && !!short);
  if (short) button.setAttribute('data-eg-short-label', tr(short));
  else button.removeAttribute('data-eg-short-label');
  if (icon) {
    const element = button.createSpan({ cls: 'eg-icon', attr: { 'aria-hidden': 'true' } });
    setIcon(element, icon);
  }
  button.createSpan({ text: tr(label), cls: 'eg-button-label' });
}
