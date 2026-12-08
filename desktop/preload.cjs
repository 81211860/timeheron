const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('timeheronDesktop', {
  isDesktop: true,
  platform: process.platform,
});
