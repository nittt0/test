
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  normalizeMessageContent
} from '@whiskeysockets/baileys';

import { Octokit } from '@octokit/rest';
import extract from 'extract-zip';
import pino from 'pino';
import dotenv from 'dotenv';

import fs from 'fs';
import path from 'path';
import os from 'os';

dotenv.config();

const WA_NUMBER = process.env.WA_NUMBER;
const OWNER_NUMBER = process.env.OWNER_NUMBER;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;

if (!WA_NUMBER || !OWNER_NUMBER || !GITHUB_TOKEN) {
  throw new Error('Periksa konfigurasi file .env');
}

const octokit = new Octokit({
  auth: GITHUB_TOKEN
});

const logger = pino({ level: 'silent' });

const AUTH_DIR = './session';
const TEMP_DIR = './temp';

const MAX_ZIP_SIZE = 50 * 1024 * 1024;
const MAX_TOTAL_SIZE = 50 * 1024 * 1024;
const MAX_FILE_SIZE = 15 * 1024 * 1024;
const MAX_FILES = 500;

const pendingUploads = new Map();

fs.mkdirSync(TEMP_DIR, { recursive: true });

function getSender(jid) {
  if (!jid) return '';
  return jid.split('@')[0].split(':')[0];
}

function isOwner(jid) {
  return getSender(jid) === OWNER_NUMBER.replace(/\D/g, '');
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
      item.name === '.env' ||
      item.name.startsWith('.env.') ||
      item.name === '.DS_Store'
    ) {
      continue;
    }

    if (item.isSymbolicLink()) continue;

    if (item.isDirectory()) {
      const nested = await getFiles(fullPath, base);
      results.push(...nested);
    } else if (item.isFile()) {
      const relativePath = path.relative(base, fullPath)
        .split(path.sep)
        .join('/');

      results.push({
        fullPath,
        relativePath
      });
    }
  }

  return results;
}

async function createRepository(zipName, visibility) {
  const repoName =
    safeName(zipName) +
    '-' +
    new Date().toISOString()
      .replace(/[-:TZ.]/g, '')
      .slice(0, 14);

  const { data: repo } =
    await octokit.repos.createForAuthenticatedUser({
      name: repoName,
      private: visibility === 'private',
      auto_init: true,
      description: 'Uploaded using WhatsApp GitHub Uploader'
    });

  return repo;
}

async function uploadToGithub(zipPath, zipName, visibility) {
  const extractDir = path.join(
    TEMP_DIR,
    'extract-' + Date.now()
  );

  fs.mkdirSync(extractDir, { recursive: true });

  try {
    // Extract ZIP
    await extract(zipPath, {
      dir: extractDir
    });

    // Read extracted files
    const files = await getFiles(extractDir);

    if (!files.length) {
      throw new Error('Tidak ada file yang bisa diupload.');
    }

    if (files.length > MAX_FILES) {
      throw new Error('Jumlah file melebihi batas 500 file.');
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
      throw new Error('Total ukuran file melebihi 50 MB.');
    }

    // Create GitHub repository
    const repo = await createRepository(
      zipName,
      visibility
    );

    const owner = repo.owner.login;
    const repository = repo.name;
    const branch = repo.default_branch;

    // Get current branch
    const { data: ref } =
      await octokit.git.getRef({
        owner,
        repo: repository,
        ref: `heads/${branch}`
      });

    const { data: parentCommit } =
      await octokit.git.getCommit({
        owner,
        repo: repository,
        commit_sha: ref.object.sha
      });

    // Upload files as Git blobs
    const treeEntries = [];

    for (const file of files) {
      const content = await fs.promises.readFile(
        file.fullPath
      );

      const { data: blob } =
        await octokit.git.createBlob({
          owner,
          repo: repository,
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

    // Create Git tree
    const { data: tree } =
      await octokit.git.createTree({
        owner,
        repo: repository,
        base_tree: parentCommit.tree.sha,
        tree: treeEntries
      });

    // Create commit
    const { data: commit } =
      await octokit.git.createCommit({
        owner,
        repo: repository,
        message: 'Upload project via WhatsApp bot',
        tree: tree.sha,
        parents: [ref.object.sha]
      });

    // Update branch
    await octokit.git.updateRef({
      owner,
      repo: repository,
      ref: `heads/${branch}`,
      sha: commit.sha
    });

    return {
      url: repo.html_url,
      name: repository,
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
    console.log('Masukkan kode tersebut di WhatsApp.');
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      console.log('WhatsApp connected!');
    }

    if (connection === 'close') {
      const statusCode =
        lastDisconnect?.error?.output?.statusCode;

      if (statusCode !== DisconnectReason.loggedOut) {
        console.log('Reconnect WhatsApp...');
        startBot();
      } else {
        console.log('Session logout. Pairing ulang diperlukan.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const m of messages) {
      try {
        if (!m.message || m.key.fromMe) continue;

        const jid = m.key.remoteJid;

        if (!jid || !jid.endsWith('@s.whatsapp.net')) {
          continue;
        }

        if (!isOwner(jid)) continue;

        const content = normalizeMessageContent(m.message);

        const textMessage =
          content?.conversation ||
          content?.extendedTextMessage?.text ||
          '';

        const command = textMessage.trim().toLowerCase();

        // COMMAND MENU
        if (command === '.menu') {
          await sock.sendMessage(jid, {
            text:
`*GITHUB UPLOADER*

Kirim file ZIP terlebih dahulu.

*COMMAND:*
.up public
.up private

*PUBLIC*
Membuat repository publik.

*PRIVATE*
Membuat repository privat.

File ZIP akan diekstrak otomatis dan isinya diupload ke GitHub.`
          });
          continue;
        }

        // RECEIVE ZIP
        const document = content?.documentMessage;

        if (document) {
          const fileName = document.fileName || '';

          if (!fileName.toLowerCase().endsWith('.zip')) {
            await sock.sendMessage(jid, {
              text: 'File harus berformat ZIP.'
            });
            continue;
          }

          if (document.fileLength > MAX_ZIP_SIZE) {
            await sock.sendMessage(jid, {
              text: 'Ukuran ZIP maksimal 50 MB.'
            });
            continue;
          }

          await sock.sendMessage(jid, {
            text: 'Sedang menerima file ZIP...'
          });

          const buffer = await downloadMediaMessage(
            m,
            'buffer',
            {},
            { logger }
          );

          if (
            buffer.length < 4 ||
            buffer.subarray(0, 2).toString() !== 'PK'
          ) {
            await sock.sendMessage(jid, {
              text: 'File ZIP tidak valid.'
            });
            continue;
          }

          const zipPath = path.join(
            TEMP_DIR,
            `upload-${Date.now()}.zip`
          );

          await fs.promises.writeFile(zipPath, buffer);

          const previous = pendingUploads.get(jid);

          if (previous?.zipPath) {
            await fs.promises.rm(previous.zipPath, {
              force: true
            });
          }

          pendingUploads.set(jid, {
            zipPath,
            fileName
          });

          await sock.sendMessage(jid, {
            text:
`*ZIP BERHASIL DITERIMA*

Nama: ${fileName}
Ukuran: ${formatSize(buffer.length)}

Sekarang pilih:

.up public
atau
.up private`
          });

          continue;
        }

        // UPLOAD COMMAND
        if (
          command === '.up public' ||
          command === '.up private'
        ) {
          const pending = pendingUploads.get(jid);

          if (!pending) {
            await sock.sendMessage(jid, {
              text: 'Kirim file ZIP terlebih dahulu.'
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

Sedang mengekstrak dan mengupload isi ZIP ke GitHub.

Mohon tunggu...`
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
Visibility: ${result.visibility.toUpperCase()}
Jumlah file: ${result.files}
Ukuran: ${result.size}

Link GitHub:
${result.url}

Semua file hasil ekstrak sudah diupload.`
            });

          } catch (error) {
            console.error('UPLOAD ERROR:', error);

            await sock.sendMessage(jid, {
              text:
`*UPLOAD GAGAL*

${error.message}

Periksa token GitHub, koneksi, dan isi ZIP.`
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

        await sock.sendMessage(m.key.remoteJid, {
          text: 'Terjadi kesalahan saat memproses pesan.'
        }).catch(() => {});
      }
    }
  });
}

startBot().catch(console.error);
