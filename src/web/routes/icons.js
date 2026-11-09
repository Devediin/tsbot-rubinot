import express from 'express';
import multer from 'multer';
import fs from 'fs';
import basicAuth from 'express-basic-auth';

const router = express.Router();

// Middleware de segurança que pega os dados do seu .env
const authMiddleware = basicAuth({
  users: { [process.env.ADMIN_USER || 'admin']: process.env.ADMIN_PASS || 'admin123' },
  challenge: true,
  unauthorizedResponse: 'Acesso negado. Credenciais inválidas.'
});

const tsIconsPath = '/home/uai_coins/ts3/teamspeak3-server_linux_amd64/files/virtualserver_1/internal/icons/';

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    if (!fs.existsSync(tsIconsPath)) {
      fs.mkdirSync(tsIconsPath, { recursive: true });
    }
    cb(null, tsIconsPath);
  },
  filename: function (req, file, cb) {
    const iconId = req.body.iconId;
    if (!iconId) {
      return cb(new Error('ID do ícone não informado.'));
    }
    cb(null, `icon_${iconId}`);
  }
});

const upload = multer({ storage: storage });

// Rota protegida para upload
router.post('/upload', authMiddleware, upload.single('iconFile'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Nenhum arquivo enviado.' });
    }

    try {
      fs.chmodSync(req.file.path, 0o777);
    } catch (chmodErr) {
      console.warn('Erro ao aplicar chmod no ícone:', chmodErr);
    }

    res.json({ success: true, message: `Ícone icon_${req.body.iconId} enviado com sucesso para a VPS!` });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message || 'Erro interno no upload' });
  }
});

export default router;
