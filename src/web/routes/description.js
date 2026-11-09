import express from 'express';
import TibiaAPI from '../../api/tibia/index.js';

const router = express.Router();

const tibiaAPI = new TibiaAPI({ worldName: process.env.WORLD_NAME });

router.post('/generate', async (req, res) => {
  try {
    const { characterName, makers } = req.body;

    if (!characterName) {
      return res.status(400).json({ error: 'Character principal (Main) requerido.' });
    }

    // 1. Valida o Main Character
    const info = await tibiaAPI.getCharacterInformation(characterName);

    if (!info?.info) {
      return res.status(404).json({ error: `Personagem principal "${characterName}" não foi encontrado.` });
    }

    if (info.info.world !== process.env.WORLD_NAME) {
      return res.status(400).json({ error: `O Main Character precisa ser do mundo ${process.env.WORLD_NAME}.` });
    }

    const characterData = {
      name: info.info.name,
      level: info.info.level,
      vocation: info.info.vocation,
      guild: info.info.guild?.name || null,
      world: info.info.world
    };

    let description = `Main: ${info.info.name}`;
    const makersData = [];
    
    // 2. Se informou makers, valida igual ao main (existência, mundo e puxa dados)
    if (makers && String(makers).trim().length > 0) {
      const makersArray = String(makers)
        .split(',')
        .map(name => name.trim())
        .filter(Boolean);

      const validMakersNames = [];

      for (const makerName of makersArray) {
        try {
          const makerInfo = await tibiaAPI.getCharacterInformation(makerName);
          
          if (!makerInfo?.info?.name) {
            return res.status(404).json({ error: `O Maker "${makerName}" não existe no Tibia.` });
          }

          if (makerInfo.info.world !== process.env.WORLD_NAME) {
            return res.status(400).json({ error: `O Maker "${makerInfo.info.name}" é de ${makerInfo.info.world}. Ele precisa ser do servidor de ${process.env.WORLD_NAME}.` });
          }

          // Guarda os dados completos do maker para exibir na tela
          makersData.push({
            name: makerInfo.info.name,
            level: makerInfo.info.level,
            vocation: makerInfo.info.vocation,
            guild: makerInfo.info.guild?.name || 'Sem guild'
          });

          validMakersNames.push(makerInfo.info.name);
        } catch (err) {
          return res.status(400).json({ error: `Erro ao validar o maker "${makerName}". Verifique o nome.` });
        }
      }
        
      if (validMakersNames.length > 0) {
        description += ` | Makers: ${validMakersNames.join(', ')}`;
      }
    }

    res.json({
      character: characterData,
      makers: makersData, // Envia a lista de makers detalhada de volta
      description
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal error' });
  }
});

export default router;
