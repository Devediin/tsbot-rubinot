import ora from 'ora';
import mongoose from 'mongoose';
import initServer from './init';
import { updateMeta } from '../api/models/meta';
import '../web/server.js';

const spinner = ora('Starting TS server BOT');

const startServer = async () => {
  try {
    spinner.start();
    
    await initServer();

    const { MONGO_URL, MONGO_DB_NAME, WORLD_NAME } = process.env;

    // Aviso de segurança visual para garantir que não estamos no banco do Global
    console.log('\n======================================================');
    console.log(`🌍 INICIANDO BOT PARA O MUNDO: ${WORLD_NAME || 'Desconhecido'}`);
    console.log(`🛡️ BANCO DE DADOS ISOLADO: ${MONGO_DB_NAME}`);
    console.log('======================================================\n');

    mongoose.connect(`${MONGO_URL}/${MONGO_DB_NAME}`, { useNewUrlParser: true, useUnifiedTopology: true }, async (error) => {
      if (error) {
        spinner.fail(`There was some error starting the server: ${error.message}`);
      } else {
        spinner.succeed(`Server running on database ${MONGO_DB_NAME}! Happy hunting!`);
      }
    });

    await updateMeta();
  } catch (error) {
    console.error(error);
  } 
};

startServer();
