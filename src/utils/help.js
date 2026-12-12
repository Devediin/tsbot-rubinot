import { COMMANDS_MAP } from './constants';

export const formatHelpMessage = (dbUserGroups = []) => {

  let response = `
[b]⚔️ RUBINOT - COMANDOS ⚔️[/b]

[b]📌 PÚBLICOS[/b]
!desc - Como colocar o nome do char na descrição
!share [level|nome] - Mostra range e amigos no share
!loot <log> - Divide loot da hunt
!hunt <nome> - Salva o último loot como hunt
!lk <nome> - Lista os matadores da última morte
!char <nome> - Estatísticas do personagem
!guild <nome> - Membros online da guild
!checkprice <item> - Preço do item. Ex: !checkprice Gnome Helmet
!foco <nome> - Ativa/desativa alerta de foco

[b]📢 CANAIS DE INFORMAÇÃO[/b]
Daily Info - Boosted do dia, online, notícias e versão
Bazaar - Leilões do Infernum encerrando em breve
Top Players - Top 25 do Infernum por experiência
Status dos Mundos - Online, tipo PvP e locked de cada mundo

[b]👤 REGISTRO E VISITANTE[/b]
Membro (Registrado ou staff): coloque [b]Main: NomeDoChar[/b] e, se tiver, [b]Makers: Nome1, Nome2[/b] na descrição. O bot adiciona esses chars aos Friends sozinho.
Visitante: acesso temporário por 24h, sem ver Friends/Enemys/Neutrals e sem entrar na lista. Pra renovar, um admin tira e recoloca o grupo Visitante (o prazo recomeça).


`;

  response += `[b]🔐 COM PERMISSÃO[/b]\n`;

  const availableCommands = Object.values(COMMANDS_MAP);

  availableCommands.forEach(({ groups = [], howToUse }) => {

    if (!howToUse) return;

    const commandName = howToUse.split(' ')[0];

    // ignora comandos públicos que já mostramos acima
    const publicCommands = ['!desc','!share','!loot','!hunt','!lk','!char','!guild','!checkprice','!foco'];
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
