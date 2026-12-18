const { app, BrowserWindow, utilityProcess, dialog } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');

let serverProcess;
let mainWindow;
const PORT = 3179;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function waitForServer(url, timeoutMs = 25000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const req = require('node:http').get(url, res => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - started > timeoutMs) reject(new Error('Сервер School AI не запустился.'));
        else setTimeout(check, 250);
      });
      req.setTimeout(1000, () => req.destroy());
    };
    check();
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: '#0b1020',
    title: 'School AI 50 ULTIMATE',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.loadURL(BASE_URL);
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(async () => {
  const dataDir = app.getPath('userData');
  fs.mkdirSync(dataDir, { recursive: true });
  // Пароли пользователей и администратора хранятся как salted scrypt-хеши в локальной базе.
  const serverPath = path.join(app.getAppPath(), 'server.mjs');
  serverProcess = utilityProcess.fork(serverPath, [], {
    cwd: dataDir,
    env: {
      ...process.env,
      PORT: String(PORT),
      NODE_ENV: 'production',
      SCHOOL_AI_DATA_DIR: dataDir,
    },
    stdio: 'pipe'
  });
  serverProcess.on('spawn', () => {});
  serverProcess.on('exit', code => {
    if (!app.isQuitting && code !== 0) {
      dialog.showErrorBox('School AI', `Внутренний сервер завершился с кодом ${code}.`);
    }
  });
  try {
    await waitForServer(BASE_URL);
    createWindow();
  } catch (error) {
    dialog.showErrorBox('Не удалось запустить School AI', `${error.message}\n\nПопробуй перезапустить приложение.`);
    app.quit();
  }
});

app.on('before-quit', () => {
  app.isQuitting = true;
  if (serverProcess && !serverProcess.killed) serverProcess.kill();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
