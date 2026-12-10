// Pure macOS menu template builder (Electron-free so desktop/test can verify accelerators directly).
// While a focused embedded tool (/tools/:toolId) is active, conflicting desktop accelerators
// (Cmd+,, Cmd+R, Cmd+0, Cmd+W) are stripped so the tool owns them and restored immediately on leave.

export function buildMenuTemplate(name, actions, options = {}) {
  const yieldTools = Boolean(options.yieldToolShortcuts);
  const accel = (accelerator) => (yieldTools ? {} : { accelerator });
  return [
    {
      label: name,
      submenu: [
        { role: 'about', label: `关于 ${name}` },
        { type: 'separator' },
        { label: '设置…', ...accel('CmdOrCtrl+,'), click: actions.settings },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${name}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        // Not role 'quit': the shell's quit flow stops the server it started and asks first
        // while work is running.
        { label: `退出 ${name}`, accelerator: 'CmdOrCtrl+Q', click: actions.quit },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '显示',
      submenu: [
        { label: '重新载入', ...accel('CmdOrCtrl+R'), click: actions.reload },
        { label: '实际大小', ...accel('CmdOrCtrl+0'), click: actions.actualSize },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入全屏幕' },
      ],
    },
    {
      label: '窗口',
      role: 'window',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { label: '关闭窗口', ...accel('CmdOrCtrl+W'), click: actions.closeWindow },
      ],
    },
    {
      label: '帮助',
      role: 'help',
      submenu: [{ label: '查看日志', click: actions.openLog }],
    },
  ];
}
