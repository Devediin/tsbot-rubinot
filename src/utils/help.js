import { COMMANDS_MAP } from './constants';
import { saudacaoNatal } from './tema.js';

export const formatHelpMessage = (dbUserGroups = []) => {

  let response = `
[b]⚔️ RUBINOT - COMANDOS ⚔️[/b]
` + saudacaoNatal() + `
[b]📌 PÚBLICOS[/b]
!desc <nome> - Bot coloca sua descrição. Ex: !desc Edililn, Maker1 (por PM)
!share [level|nome] - Mostra range e amigos no share
!loot <log> - Divide loot da hunt
!hunt <nome> - Salva o último loot como hunt
!lk <nome> - Lista os matadores da última morte
!char <nome> - Estatísticas do personagem
!guild <nome> - Membros online da guild
!checkprice <item> - Preço do item. Ex: !checkprice Gnome Helmet
!foco <nome> - Ativa/desativa alerta de foco
!resp [lista|código|sair] - Fila de respawn. Ex: !resp, !resp falcon, !resp sair

[b]📢 CANAIS DE INFORMAÇÃO[/b]
📅 Daily Info - Boosted do dia, online, notícias e versão
🛒 Char Bazaar - Leilões do Infernum encerrando em breve
🏆 Top Players - Top 10 por vocação do Infernum por experiência
🌐 Status dos Mundos - Online, tipo PvP e locked de cada mundo
💀 Last Deaths - Mortes PvP/PvE do dia (só membros)
🎯 Hunted Tracker - Hunteds online + exiva (só membros)
🌍 Transferências - Quem chegou/saiu do mundo (30 dias)
🚫 Bans - Bans recentes
⚔️ War - Placar de mortes friend x hunted (só membros)
Respawn List / Respawn - Lista e fila de respawn (!resp)

[b]👤 REGISTRO E VISITANTE[/b]
Sem descrição? Mande por PM pro bot: [b]!desc NomeDoChar[/b] (com makers: [b]!desc NomeDoChar, Maker1, Maker2[/b]). O bot valida no Rubinot e coloca a descrição pra você.
Membro (Registrado ou staff): descrição no formato [b]Main: NomeDoChar[/b] e, se tiver, [b]Makers: Nome1, Nome2[/b] — pelo !desc ou manual. O bot adiciona esses chars sozinho: Main no Friends e Makers no Friends Makers.
Visitante: acesso temporário por 24h, sem ver Friends/Friends Makers/Hunteds/Neutrals e sem entrar na lista. Pra renovar, um admin tira e recoloca o grupo Visitante (o prazo recomeça).


`;

  // !scan é staff e só por PM: só aparece no help de quem pode usar
  // (Bot Admin/Bot Moderator aqui; Server Admin também pode usar).
  const isScanStaff = (dbUserGroups || []).some(
    ({ name }) => name === 'Bot Admin' || name === 'Bot Moderator'
  );
  if (isScanStaff) {
    response += `[b]🛡️ STAFF (só por PM)[/b]\n`;
    response += `!scan <nome> - Vínculos declarados do char (Main/Makers), com confiança rotulada. Ex: !scan NomeDoChar\n\n`;
  }

  response += `[b]🔐 COM PERMISSÃO[/b]\n`;

  const availableCommands = Object.values(COMMANDS_MAP);

  availableCommands.forEach(({ groups = [], howToUse }) => {

    if (!howToUse) return;

    const commandName = howToUse.split(' ')[0];

    // ignora comandos públicos que já mostramos acima
    const publicCommands = ['!desc','!share','!loot','!hunt','!lk','!char','!guild','!checkprice','!foco','!resp'];
    if (publicCommands.includes(commandName)) return;

    let isVisible = false;

    dbUserGroups.forEach(({ name }) => {
      if (groups.includes(name)) {
        isVisible = true;
      }
    });

    if (groups.length === 0 || isVisible) {
      response += `${howToUse}\n`;
    }

  });

  return response;
};
