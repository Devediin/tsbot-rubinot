import mongoose from 'mongoose';
import initServer from './init';
import { createChannel } from './channels';
import { INITIAL_CHANNELS } from '../utils/constants';

export const createChannels = async (spinner) => {
  try {
    if (spinner) spinner.text = 'Creating Rubinot Channels';

    const { MONGO_URL, MONGO_DB_NAME } = process.env;

    await mongoose.connect(`${MONGO_URL}/${MONGO_DB_NAME}`, {
      useNewUrlParser: true,
      useUnifiedTopology: true,
    });

    if (spinner) spinner.text = 'Connected to Rubinot DB successfully';
    const teamspeak = await initServer();

    for (const ch of INITIAL_CHANNELS) {
      try {
        await createChannel(teamspeak, ch);
      } catch (err) {
        console.error(`[CREATE CHANNELS] Erro criando ${ch.name}:`, err.message);
      }
    }

    if (spinner) spinner.succeed('Rubinot Channels created successfully');
  } catch (error) {
    if (spinner) spinner.fail('Error creating Rubinot channels');
    console.error(error);
  }
};
