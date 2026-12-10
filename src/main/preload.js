const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('api', {
  getData:      ()       => ipcRenderer.invoke('get-data'),
  saveSettings: (s)      => ipcRenderer.invoke('save-settings', s),
  addSite:      (site)   => ipcRenderer.invoke('add-site', site),
  removeSite:   (domain) => ipcRenderer.invoke('remove-site', domain),
  logSession:   (s)      => ipcRenderer.invoke('log-session', s),
  manualStart:  (p)      => ipcRenderer.invoke('manual-start', p),
  manualStop:   ()       => ipcRenderer.invoke('manual-stop'),
  manualState:  ()       => ipcRenderer.invoke('manual-state'),
  getRunningApps: ()     => ipcRenderer.invoke('get-running-apps'),
  updateSite:   (domain, site) => ipcRenderer.invoke('update-site', { domain, site }),
  applySyncedData: (data) => ipcRenderer.invoke('apply-synced-data', data),
  saveTaxonomy: (t)      => ipcRenderer.invoke('save-taxonomy', t),
  recordBadges: (ids)    => ipcRenderer.invoke('record-badges', ids),
  addPastSession: (p)    => ipcRenderer.invoke('add-past-session', p),
  editSession:  (p)      => ipcRenderer.invoke('edit-session', p),
  deleteSession: (p)     => ipcRenderer.invoke('delete-session', p),

  minimize:    () => ipcRenderer.send('window-minimize'),
  maximize:    () => ipcRenderer.send('window-maximize'),
  close:       () => ipcRenderer.send('window-close'),
  closeSticky: () => ipcRenderer.send('close-sticky'),   // ← X button
  toggleSticky:() => ipcRenderer.send('toggle-sticky'),
  openMain:    () => ipcRenderer.send('open-main'),
  stickyDragStart: () => ipcRenderer.send('sticky-drag-start'),
  stickyDragEnd:   () => ipcRenderer.send('sticky-drag-end'),
  setStickyExpanded: (expanded) => ipcRenderer.send('set-sticky-expanded', expanded),
  setStickyHeight: (h) => ipcRenderer.send('set-sticky-height', h),
  requestAccessibility: () => ipcRenderer.send('request-accessibility'),
  installUpdate: () => ipcRenderer.send('install-update'),

  on:  (ch, fn) => {
    const ok = ['active-window','auto-track-update','stats-updated','settings-updated','idle-state','tracking-method','trigger-sync','manual-update','accessibility','update-ready']
    if (ok.includes(ch)) ipcRenderer.on(ch, (_, d) => fn(d))
  },
})
