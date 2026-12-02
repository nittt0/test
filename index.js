
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  normalizeMessageContent
} from '@whiskeysockets/baileys';

import { Octokit } from '@octokit/rest';
import extract from 'extract-zip';
import pino from 'pino';

import fs from 'fs';
import path from 'path';

import config from './config.js';

const {
  WA_NUMBER,
  OWNER_NUMBER,
  GITHUB_TOKEN,
  MAX_ZIP_SIZE,
  MAX_TOTAL_SIZE,
  MAX_FILES
} = config;

if (!WA_NUMBER || !OWNER_NUMBER || !GITHUB_TOKEN) {
  throw new Error('Config.js belum diisi dengan benar.');
}

const octokit = new Octokit({
  auth: GITHUB_TOKEN
});

const logger = pino({
  level: 'silent'
});

const AUTH_DIR = './session';
const TEMP_DIR = './temp';

const MAX_FILE_SIZE = 15 * 1024 * 1024;

const pendingUploads = new Map();

let isConnecting = false;

fs.mkdirSync(TEMP_DIR, { recursive: true });

function senderNumber(jid) {
  return (jid || '').split('@')[0].split(':')[0];
}

function isOwner(jid) {
  return senderNumber(jid) === OWNER_NUMBER.replace(/\D/g, '');
}

function safeName(name) {
  return name
    .replace(/\.zip$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 65) || 'project';
}

function formatSize(bytes) {
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

async function getFiles(directory, base = directory) {
  let results = [];

  const items = await fs.promises.readdir(directory, {
    withFileTypes: true
  });

  for (const item of items) {
    const fullPath = path.join(directory, item.name);

    if (
      item.name === 'node_modules' ||
      item.name === '.git' ||
      item.name === '.DS_Store' ||
      item.name === '__MACOSX' ||
      item.name === '.env' ||
      item.name.startsWith('.env.')
    ) {
      continue;
    }

    if (item.isSymbolicLink()) {
      continue;
    }

    if (item.isDirectory()) {
      results.push(...await getFiles(fullPath, base));
    } else if (item.isFile()) {
      results.push({
        fullPath,
        relativePath: path.relative(base, fullPath)
          .split(path.sep)
          .join('/')
      });
    }
  }

  return results;
}

async function createRepository(name, visibility) {
  const repoName = safeName(name) + '-' + Date.now();

  const { data } = await octokit.repos.createForAuthenticatedUser({
    name: repoName,
    private: visibility === 'private',
    auto_init: true,
    description: 'Uploaded using WhatsApp GitHub Uploader'
  });

  return data;
}

async function uploadToGithub(zipPath, zipName, visibility) {
  const extractDir = path.resolve(
    TEMP_DIR,
    'extract-' + Date.now()
  );

  await fs.promises.mkdir(extractDir, {
    recursive: true
  });

  try {
    await extract(zipPath, {
      dir: extractDir
    });

    const files = await getFiles(extractDir);

    if (!files.length) {
      throw new Error('ZIP tidak memiliki file yang bisa diupload.');
    }

    if (files.length > MAX_FILES) {
      throw new Error(`Maksimal ${MAX_FILES} file.`);
    }

    let totalSize = 0;

    for (const file of files) {
      const stat = await fs.promises.stat(file.fullPath);

      if (stat.size > MAX_FILE_SIZE) {
        throw new Error(
          `File terlalu besar: ${file.relativePath}`
        );
      }

      totalSize += stat.size;
    }

    if (totalSize > MAX_TOTAL_SIZE) {
      throw new Error('Total ukuran file melebihi batas.');
    }

    const repo = await createRepository(
      zipName,
      visibility
    );

    const owner = repo.owner.login;
    const repoName = repo.name;
    const branch = repo.default_branch;

    const { data: ref } = await octokit.git.getRef({
      owner,
      repo: repoName,
      ref: `heads/${branch}`
    });

    const { data: parentCommit } =
      await octokit.git.getCommit({
        owner,
        repo: repoName,
        commit_sha: ref.object.sha
      });

    const treeEntries = [];

    for (const file of files) {
      const content = await fs.promises.readFile(
        file.fullPath
      );

      const { data: blob } = await octokit.git.createBlob({
        owner,
        repo: repoName,
        content: content.toString('base64'),
        encoding: 'base64'
      });

      treeEntries.push({
        path: file.relativePath,
        mode: '100644',
        type: 'blob',
        sha: blob.sha
      });
    }

    const { data: tree } = await octokit.git.createTree({
      owner,
      repo: repoName,
      base_tree: parentCommit.tree.sha,
      tree: treeEntries
    });

    const { data: commit } = await octokit.git.createCommit({
      owner,
      repo: repoName,
      message: 'Upload project via WhatsApp',
      tree: tree.sha,
      parents: [ref.object.sha]
    });

    await octokit.git.updateRef({
      owner,
      repo: repoName,
      ref: `heads/${branch}`,
      sha: commit.sha
    });

    return {
      url: repo.html_url,
      name: repoName,
      files: files.length,
      size: formatSize(totalSize),
      visibility
    };

  } finally {
    await fs.promises.rm(extractDir, {
      recursive: true,
      force: true
    });
  }
}

async function startBot() {
  if (isConnecting) return;
  isConnecting = true;

  const { state, saveCreds } =
    await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ['GitHub Uploader', 'Chrome', '1.0.0']
  });

  sock.ev.on('creds.update', saveCreds);

  if (!state.creds.registered) {
    const code = await sock.requestPairingCode(
      WA_NUMBER.replace(/\D/g, '')
    );

    console.log('\n================================');
    console.log('WHATSAPP PAIRING CODE');
    console.log(code);
    console.log('================================\n');
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      isConnecting = false;
      console.log('WhatsApp berhasil terhubung.');
    }

    if (connection === 'close') {
      isConnecting = false;

      const statusCode =
        lastDisconnect?.error?.output?.statusCode;

      if (statusCode !== DisconnectReason.loggedOut) {
        console.log('Koneksi terputus. Menghubungkan ulang...');

        setTimeout(() => {
          startBot().catch(console.error);
        }, 3000);
      } else {
        console.log('Session logout. Hapus folder session lalu pairing ulang.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const message of messages) {
      const jid = message.key.remoteJid;

      try {
        if (!message.message || message.key.fromMe) continue;
        if (!jid || !jid.endsWith('@s.whatsapp.net')) continue;
        if (!isOwner(jid)) continue;

        const content = normalizeMessageContent(
          message.message
        );

        const textMessage =
          content?.conversation ||
          content?.extendedTextMessage?.text ||
          '';

        const command = textMessage.trim().toLowerCase();

        // MENU
        if (command === '.menu') {
          await sock.sendMessage(jid, {
            text:
`*GITHUB UPLOADER*

Kirim file ZIP ke bot.

*COMMAND*
.up public
.up private

PUBLIC  : Repository publik
PRIVATE : Repository privat

ZIP akan diekstrak otomatis.`
          });
          continue;
        }

        // CANCEL
        if (command === '.cancel') {
          const pending = pendingUploads.get(jid);

          if (pending) {
            await fs.promises.rm(pending.zipPath, {
              force: true
            });

            pendingUploads.delete(jid);
          }

          await sock.sendMessage(jid, {
            text: 'Upload dibatalkan.'
          });

          continue;
        }

        // RECEIVE ZIP
        const document = content?.documentMessage;

        if (document) {
          const fileName = document.fileName || '';

          if (!fileName.toLowerCase().endsWith('.zip')) {
            await sock.sendMessage(jid, {
              text: 'Kirim file dengan format ZIP.'
            });
            continue;
          }

          if (pendingUploads.has(jid)) {
            await sock.sendMessage(jid, {
              text: 'Masih ada ZIP yang menunggu diproses. Gunakan .cancel terlebih dahulu.'
            });
            continue;
          }

          if (
            document.fileLength &&
            document.fileLength > MAX_ZIP_SIZE
          ) {
            await sock.sendMessage(jid, {
              text: 'Ukuran ZIP maksimal 50 MB.'
            });
            continue;
          }

          await sock.sendMessage(jid, {
            text: 'Sedang mengunduh file ZIP...'
          });

          const buffer = await downloadMediaMessage(
            message,
            'buffer',
            {},
            { logger }
          );

          if (
            buffer.length > MAX_ZIP_SIZE ||
            buffer.length < 4 ||
            buffer[0] !== 0x50 ||
            buffer[1] !== 0x4b
          ) {
            await sock.sendMessage(jid, {
              text: 'File ZIP tidak valid atau ukurannya terlalu besar.'
            });
            continue;
          }

          const zipPath = path.join(
            TEMP_DIR,
            `upload-${Date.now()}.zip`
          );

          await fs.promises.writeFile(zipPath, buffer);

          pendingUploads.set(jid, {
            zipPath,
            fileName
          });

          await sock.sendMessage(jid, {
            text:
`*ZIP BERHASIL DITERIMA*

Nama: ${fileName}
Ukuran: ${formatSize(buffer.length)}

Pilih mode upload:

.up public
.up private

Gunakan .cancel untuk membatalkan.`
          });

          continue;
        }

        // UPLOAD
        if (
          command === '.up public' ||
          command === '.up private'
        ) {
          const pending = pendingUploads.get(jid);

          if (!pending) {
            await sock.sendMessage(jid, {
              text: 'Kirim ZIP terlebih dahulu.'
            });
            continue;
          }

          const visibility = command.includes('private')
            ? 'private'
            : 'public';

          await sock.sendMessage(jid, {
            text:
`*UPLOAD DIMULAI*

Mode: ${visibility.toUpperCase()}
File: ${pending.fileName}

Sedang mengekstrak dan mengupload file...`
          });

          try {
            const result = await uploadToGithub(
              pending.zipPath,
              pending.fileName,
              visibility
            );

            await sock.sendMessage(jid, {
              text:
`*UPLOAD BERHASIL*

Repository: ${result.name}
Mode: ${result.visibility.toUpperCase()}
Jumlah file: ${result.files}
Ukuran: ${result.size}

Link:
${result.url}

Seluruh file hasil ekstrak sudah diupload.`
            });

          } catch (error) {
            console.error('UPLOAD ERROR:', error);

            await sock.sendMessage(jid, {
              text:
`*UPLOAD GAGAL*

${error.message}

Periksa token GitHub dan isi ZIP.`
            });

          } finally {
            pendingUploads.delete(jid);

            await fs.promises.rm(pending.zipPath, {
              force: true
            });
          }

          continue;
        }

      } catch (error) {
        console.error('MESSAGE ERROR:', error);

        await sock.sendMessage(jid, {
          text: 'Terjadi kesalahan saat memproses pesan.'
        }).catch(() => {});
      }
    }
  });
}

startBot().catch(error => {
  console.error('BOT ERROR:', error);
  process.exitCode = 1;
});
