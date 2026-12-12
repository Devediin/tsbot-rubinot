// tema.js — tema natalino temporário (pedido do Edson, 2026-12-12).
// Ativo até 2026-12-31 23:59 (America/Sao_Paulo); em 2027-01-01
// desliga sozinho e os textos voltam ao normal no próximo ciclo,
// sem desfazer manual. Nome de canal funcional NÃO muda (matchers
// por nome intactos) — tema só em descrição/cabeçalho/saudação.

const FIM_TEMA = '2026-12-31';

function dataBRT(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function temaNatalinoAtivo(date = new Date()) {
  return dataBRT(date) <= FIM_TEMA;
}

// Prefixo curto pra cabeçalho de descrição de canal.
export function prefixoNatal(date = new Date()) {
  return temaNatalinoAtivo(date) ? '🎄 ' : '';
}

// Saudação curta pra boas-vindas/help (vazia fora do tema).
export function saudacaoNatal(date = new Date()) {
  return temaNatalinoAtivo(date) ? '🎄 Feliz Natal e boas festas! 🎅\n' : '';
}

// Rodapé discreto (vazio fora do tema).
export function rodapeNatal(date = new Date()) {
  return temaNatalinoAtivo(date) ? '🎄 Feliz Natal! 🎅' : '';
}
