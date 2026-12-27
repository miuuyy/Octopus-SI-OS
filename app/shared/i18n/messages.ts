/**
 * Native-shell strings owned by the main process (application menus, context
 * menus and native dialogs). The renderer catalog under `src/i18n` remains the
 * source of truth for React surfaces; keys that describe the same text keep the
 * same key name, wording and placeholders here so the two never drift apart.
 *
 * The English table defines `MessageKey`, and the Simplified Chinese table is a
 * complete `Record<MessageKey, string>`, so a missing translation fails the
 * type check instead of falling back at runtime.
 */
export const interfaceLanguages = ["system", "en", "zh-Hans"] as const;

export type InterfaceLanguage = (typeof interfaceLanguages)[number];

export type ResolvedLocale = "en" | "zh-Hans";

const en = {
  "common.undo": "Undo",

  "command.navigate_back.label": "Back",
  "command.navigate_forward.label": "Forward",

  "settings.title": "Settings",
  "settings.about.updateCurrent": "Octopus {version} is up to date.",

  "menu.file": "File",
  "menu.edit": "Edit",
  "menu.view": "View",
  "menu.window": "Window",
  "menu.help": "Help",

  "menu.app.about": "About Octopus",
  "menu.app.checkForUpdates": "Check for Updates…",
  "menu.app.services": "Services",
  "menu.app.hide": "Hide Octopus",
  "menu.app.hideOthers": "Hide Others",
  "menu.app.unhide": "Show All",
  "menu.app.quit": "Quit Octopus",

  "menu.file.newWindow": "New Window",
  "menu.file.newTab": "New Tab",
  "menu.file.newTask": "New Task",
  "menu.file.attachFiles": "Attach Files…",
  "menu.file.attachProjectedFile": "Attach Projected File…",
  "menu.file.copyTaskAsMarkdown": "Copy Task as Markdown",
  "menu.file.copyRunId": "Copy Run ID",
  "menu.file.copyWorkingDirectory": "Copy Working Directory",
  "menu.file.togglePinTask": "Pin or Unpin Task",
  "menu.file.closeWindow": "Close Window",
  "menu.file.exit": "Exit Octopus",

  "menu.edit.redo": "Redo",
  "menu.edit.cut": "Cut",
  "menu.edit.copy": "Copy",
  "menu.edit.paste": "Paste",
  "menu.edit.selectAll": "Select All",
  "menu.edit.toggleDictation": "Toggle Dictation",

  "menu.view.commandMenu": "Command Menu…",
  "menu.view.openBrowser": "Open Browser",
  "menu.view.previousSurface": "Previous Surface",
  "menu.view.nextSurface": "Next Surface",
  "menu.view.toggleSidebar": "Toggle Sidebar",
  "menu.view.toggleSplit": "Toggle Split View",
  "menu.view.toggleTaskSummary": "Toggle Task Summary",
  "menu.view.openTerminal": "Open Terminal",
  "menu.view.openTaskBrowser": "Open Task Browser",
  "menu.view.openChanges": "Open Worker Environment Changes",
  "menu.view.openModelPicker": "Open Model Picker",
  "menu.view.openSideTask": "Open Side Task",
  "menu.view.zoomIn": "Zoom In",
  "menu.view.zoomOut": "Zoom Out",
  "menu.view.actualSize": "Actual Size",
  "menu.view.exitFullScreen": "Exit Full Screen",
  "menu.view.fullScreen": "Full Screen",
  "menu.view.toggleFullScreen": "Toggle Full Screen",
  "menu.view.minimize": "Minimize",
  "menu.view.restore": "Restore",
  "menu.view.maximize": "Maximize",
  "menu.view.mainWindow": "Main Window",
  "menu.view.window": "Window {number}",

  "menu.help.documentation": "Documentation",
  "menu.help.troubleshooting": "Troubleshooting",
  "menu.help.reportProblem": "Report a Problem…",
  "menu.help.releaseNotes": "Release Notes",

  "menu.spell.noSuggestions": "No spelling suggestions",
  "menu.spell.addToDictionary": "Add to dictionary",

  "menu.tray.show": "&Show Octopus",
  "menu.tray.newWindow": "New &Window",
  "menu.tray.newTask": "New &Task",
  "menu.tray.openHome": "Open &Home",
  "menu.tray.settings": "Settin&gs…",
  "menu.tray.exit": "E&xit Octopus",
  "menu.tray.unreadOne": "1 unread item",
  "menu.tray.unreadMany": "{count} unread items",
  "menu.tray.jumpListNewWindowTitle": "New window",
  "menu.tray.jumpListNewWindowDescription": "Open a new Octopus window",

  "dialog.archiveFailed": "Octopus could not archive Home",
  "dialog.updateUnavailable": "Check for updates is available in packaged macOS and Windows x64 builds.",
  "dialog.currentVersion": "Current version: {version}",
  "dialog.updateCheckFailed": "Could not check for updates.",
  "dialog.chooseDownloadsFolder": "Choose Downloads Folder",
  "dialog.chooseFile": "Choose a file",
  "dialog.chooseFolder": "Choose a folder",
  "dialog.choose": "Choose",
  "dialog.saveFile": "Save file",
  "dialog.exportSetup": "Export setup",
  "dialog.importSetup": "Import setup",
  "dialog.octopusSetupFilter": "Octopus setup",
  "dialog.attachFolder": "Attach folder",
  "dialog.attach": "Attach",
  "dialog.attachFolderMessage": "Choose a folder to attach",
  "dialog.attachFilesOrFoldersMessage": "Choose files or folders to attach",
  "dialog.attachFilesMessage": "Choose files to attach",
  "dialog.chooseSavedHome": "Choose a saved Octopus Home",
  "dialog.useThisHome": "Use this Home",
  "dialog.chooseSavedHomeMessage": "Select the Home you kept when the problem occurred. Octopus will only read it.",
  "dialog.saveProblemReport": "Save problem report",
  "dialog.textReportFilter": "Text report",
  "dialog.reportProblem": "Report a Problem",
  "dialog.reportUnavailableTitle": "Problem report unavailable",
  "dialog.reportUnavailableMessage": "The report window could not load.",
  "dialog.reportUnavailableDetail": "Client logs remain in the selected Home's client/logs directory. See Troubleshooting in the Help menu.",
  "dialog.couldNotOpenBrowser": "Could not open your browser.",
  "dialog.windowStoppedWorking": "This Octopus window stopped working.",
  "dialog.windowStoppedWorkingDetail": "Your tasks keep running. Reload the window to continue.",
  "dialog.reload": "Reload",
  "dialog.notNow": "Not Now",
} as const;

export type MessageKey = keyof typeof en;

const zhHans: Record<MessageKey, string> = {
  "common.undo": "撤销",

  "command.navigate_back.label": "后退",
  "command.navigate_forward.label": "前进",

  "settings.title": "设置",
  "settings.about.updateCurrent": "Octopus {version} 已是最新版本。",

  "menu.file": "文件",
  "menu.edit": "编辑",
  "menu.view": "查看",
  "menu.window": "窗口",
  "menu.help": "帮助",

  "menu.app.about": "关于 Octopus",
  "menu.app.checkForUpdates": "检查更新…",
  "menu.app.services": "服务",
  "menu.app.hide": "隐藏 Octopus",
  "menu.app.hideOthers": "隐藏其他",
  "menu.app.unhide": "显示全部",
  "menu.app.quit": "退出 Octopus",

  "menu.file.newWindow": "新建窗口",
  "menu.file.newTab": "新建标签页",
  "menu.file.newTask": "新建任务",
  "menu.file.attachFiles": "附加文件…",
  "menu.file.attachProjectedFile": "附加投影文件…",
  "menu.file.copyTaskAsMarkdown": "将任务复制为 Markdown",
  "menu.file.copyRunId": "复制运行 ID",
  "menu.file.copyWorkingDirectory": "复制工作目录",
  "menu.file.togglePinTask": "固定或取消固定任务",
  "menu.file.closeWindow": "关闭窗口",
  "menu.file.exit": "退出 Octopus",

  "menu.edit.redo": "重做",
  "menu.edit.cut": "剪切",
  "menu.edit.copy": "复制",
  "menu.edit.paste": "粘贴",
  "menu.edit.selectAll": "全选",
  "menu.edit.toggleDictation": "切换听写",

  "menu.view.commandMenu": "命令菜单…",
  "menu.view.openBrowser": "打开浏览器",
  "menu.view.previousSurface": "上一个界面",
  "menu.view.nextSurface": "下一个界面",
  "menu.view.toggleSidebar": "切换侧边栏",
  "menu.view.toggleSplit": "切换分屏视图",
  "menu.view.toggleTaskSummary": "切换任务摘要",
  "menu.view.openTerminal": "打开终端",
  "menu.view.openTaskBrowser": "打开任务浏览器",
  "menu.view.openChanges": "打开工作环境变更",
  "menu.view.openModelPicker": "打开模型选择器",
  "menu.view.openSideTask": "打开侧边任务",
  "menu.view.zoomIn": "放大",
  "menu.view.zoomOut": "缩小",
  "menu.view.actualSize": "实际大小",
  "menu.view.exitFullScreen": "退出全屏",
  "menu.view.fullScreen": "全屏",
  "menu.view.toggleFullScreen": "切换全屏",
  "menu.view.minimize": "最小化",
  "menu.view.restore": "还原",
  "menu.view.maximize": "最大化",
  "menu.view.mainWindow": "主窗口",
  "menu.view.window": "窗口 {number}",

  "menu.help.documentation": "文档",
  "menu.help.troubleshooting": "故障排除",
  "menu.help.reportProblem": "报告问题…",
  "menu.help.releaseNotes": "发行说明",

  "menu.spell.noSuggestions": "没有拼写建议",
  "menu.spell.addToDictionary": "添加到词典",

  "menu.tray.show": "显示 Octopus(&S)",
  "menu.tray.newWindow": "新建窗口(&W)",
  "menu.tray.newTask": "新建任务(&T)",
  "menu.tray.openHome": "打开 Home(&H)",
  "menu.tray.settings": "设置(&G)…",
  "menu.tray.exit": "退出 Octopus(&X)",
  "menu.tray.unreadOne": "1 个未读项",
  "menu.tray.unreadMany": "{count} 个未读项",
  "menu.tray.jumpListNewWindowTitle": "新建窗口",
  "menu.tray.jumpListNewWindowDescription": "打开一个新的 Octopus 窗口",

  "dialog.archiveFailed": "Octopus 无法归档 Home",
  "dialog.updateUnavailable": "检查更新仅在打包的 macOS 和 Windows x64 版本中可用。",
  "dialog.currentVersion": "当前版本：{version}",
  "dialog.updateCheckFailed": "无法检查更新。",
  "dialog.chooseDownloadsFolder": "选择下载文件夹",
  "dialog.chooseFile": "选择文件",
  "dialog.chooseFolder": "选择文件夹",
  "dialog.choose": "选择",
  "dialog.saveFile": "保存文件",
  "dialog.exportSetup": "导出配置",
  "dialog.importSetup": "导入配置",
  "dialog.octopusSetupFilter": "Octopus 配置",
  "dialog.attachFolder": "附加文件夹",
  "dialog.attach": "附加",
  "dialog.attachFolderMessage": "选择要附加的文件夹",
  "dialog.attachFilesOrFoldersMessage": "选择要附加的文件或文件夹",
  "dialog.attachFilesMessage": "选择要附加的文件",
  "dialog.chooseSavedHome": "选择已保存的 Octopus Home",
  "dialog.useThisHome": "使用此 Home",
  "dialog.chooseSavedHomeMessage": "选择问题发生时保留的 Home。Octopus 只会读取它。",
  "dialog.saveProblemReport": "保存问题报告",
  "dialog.textReportFilter": "文本报告",
  "dialog.reportProblem": "报告问题",
  "dialog.reportUnavailableTitle": "问题报告不可用",
  "dialog.reportUnavailableMessage": "报告窗口无法加载。",
  "dialog.reportUnavailableDetail": "客户端日志仍位于所选 Home 的 client/logs 目录中。请参阅“帮助”菜单中的“故障排除”。",
  "dialog.couldNotOpenBrowser": "无法打开浏览器。",
  "dialog.windowStoppedWorking": "此 Octopus 窗口已停止工作。",
  "dialog.windowStoppedWorkingDetail": "你的任务仍在运行。重新加载窗口即可继续。",
  "dialog.reload": "重新加载",
  "dialog.notNow": "暂不",
};

export const mainMessages: Record<ResolvedLocale, Record<MessageKey, string>> = {
  en,
  "zh-Hans": zhHans,
};

export function isInterfaceLanguage(value: unknown): value is InterfaceLanguage {
  return interfaceLanguages.includes(value as InterfaceLanguage);
}

export function resolveMainLocale(preference: InterfaceLanguage, systemLanguage: string | undefined): ResolvedLocale {
  if (preference === "en" || preference === "zh-Hans") return preference;
  return /^zh\b/i.test(systemLanguage ?? "") ? "zh-Hans" : "en";
}

export function mainTranslate(
  locale: ResolvedLocale,
  key: MessageKey,
  params?: Readonly<Record<string, string | number>>,
): string {
  const table: Readonly<Record<string, string>> = mainMessages[locale] ?? mainMessages.en;
  const template = table[key] ?? (mainMessages.en as Readonly<Record<string, string>>)[key];
  if (typeof template !== "string") return key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (
    Object.hasOwn(params, name) ? String(params[name]) : match
  ));
}
