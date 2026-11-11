import ora from 'ora';
import mongoose from 'mongoose';
import initServer from './init';
import { updateMeta } from '../api/models/meta';

const spinner = ora('Starting TS server BOT');

const startServer = async () => {
  try {
    const { MONGO_URL, MONGO_DB_NAME, WORLD_NAME } = process.env;
    const mongoUri = `${MONGO_URL || 'mongodb://127.0.0.1:27017'}/${MONGO_DB_NAME || 'tsbot_rubinot_db'}`;

    spinner.start('Conectando ao MongoDB...');

    // 1. Conecta ao MongoDB primeiro e aguarda o sucesso
    await mongoose.connect(mongoUri, {
      useNewUrlParser: true,
      useUnifiedTopology: true,
    });

    spinner.succeed(`Conectado ao banco de dados MongoDB: ${MONGO_DB_NAME || 'tsbot_rubinot_db'}`);

    console.log('\n======================================================');
    console.log(`🌍 BOT RUBINOT INICIADO PARA O MUNDO: ${WORLD_NAME || 'Infernum I'}`);
    console.log(`🛡️ BANCO DE DADOS ISOLADO: ${MONGO_DB_NAME || 'tsbot_rubinot_db'}`);
    console.log('======================================================\n');

    // 2. Inicia a conexão com o TS3
    spinner.start('Conectando ao TeamSpeak 3...');
    await initServer();
    spinner.succeed('Bot Rubinot conectado ao TS3 com sucesso!');

    await updateMeta();
  } catch (error) {
    spinner.fail(`Erro ao iniciar o servidor: ${error.message || error}`);
    console.error(error);
  } 
};

startServer();
