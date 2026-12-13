import { TeamSpeak } from 'ts3-nodejs-library';
import 'dotenv/config';

const {
  TS3_HOST = '127.0.0.1',
  TS3_QUERY_PORT = 10011,
  TS3_USERNAME = 'serveradmin',
  TS3_PASSWORD
} = process.env;

async function run() {
  try {
    console.log('🔌 Conectando ao TS3 ServerQuery...');
    const ts3 = await TeamSpeak.connect({
      host: TS3_HOST,
      queryport: Number(TS3_QUERY_PORT),
      username: TS3_PASSWORD ? TS3_USERNAME : 'serveradmin',
      password: TS3_PASSWORD,
      nickname: 'VServerCreator'
    });

    console.log('🛠️ Criando novo Servidor Virtual (Rubinot)...');
    
    // Executa comando ServerQuery para criar o 2º servidor virtual na porta 9988
    const res = await ts3.execute('servercreate', {
      virtualserver_name: 'SPK Team - Rubinot',
      virtualserver_port: 9988,
      virtualserver_maxclients: 64
    });

    const responseData = Array.isArray(res) ? res[0] : res;

    console.log('\n======================================================');
    console.log('🎉 SERVIDOR VIRTUAL DO RUBINOT CRIADO COM SUCESSO!');
    console.log('======================================================');
    console.log(`📌 ID do Servidor (SID): ${responseData.sid || '2'}`);
    console.log(`📌 Porta de Conexão (UDP): 9988`);
    console.log(`🔑 Token de Admin (Privilege Key): ${responseData.token}`);
    console.log('======================================================\n');
    console.log('💡 DICA: Conecte no seu TS3 em "spkteam.duckdns.org:9988" e use a chave de privilégio acima para ser Admin!');

    await ts3.quit();
  } catch (err) {
    if (err.message && err.message.includes('port in use')) {
      console.log('ℹ️ O servidor virtual na porta 9988 já existe!');
    } else {
      console.error('❌ Erro ao criar servidor virtual:', err.message || err);
    }
  }
}

run();
