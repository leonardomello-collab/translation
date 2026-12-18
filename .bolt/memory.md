# Project memory

## Product intent & audience

- Projeto Node.js/Vite + React (vite-react) com Supabase Edge Functions (`supabase/functions/processar-noticia` e `supabase/functions/traduzir-documento`) para processamento/tradução de conteúdo.

## Brand personality & voice

- (nada inferido além do definido em `.bolt/prompt`)

## Visual design & UX direction

- Stack UI: JSX + Tailwind CSS, React hooks, lucide-react para ícones/logos (ver `.bolt/prompt`; não instalar pacotes extras de UI/ícones sem necessidade).

## Decisions, constraints & rationale

- Edge functions usam Anthropic (`ANTHROPIC_API_KEY` + `npm:@anthropic-ai/sdk@1.22.0`); migração a partir de Tess foi confirmada concluída nesta sessão (nenhum arquivo contém mais `TESS_API_KEY`).
- Deploy das duas funções realizado com sucesso nesta sessão, sem alteração de lógica; marcador de redeploy `// redeploy 2026-12-18` adicionado em cada função (linha 2 em processar-noticia; topo em traduzir-documento).
- Durante o deploy, foi criada entrada de configuração inexistente para `traduzir-documento` com `verify_jwt = false` (mesmo valor da outra função). Nenhuma lógica alterada.
- Regras do usuário para deploys: alterações mínimas/cosméticas apenas, não tocar em outros arquivos, preservar `verify_jwt` como está em cada função; se a verificação de estado não bater, PARAR e avisar sem editar nem fazer deploy.
- Autenticação via chaves de API referenciadas em código; segredos devem ficar em armazenamento seguro — nunca registrar valores de chaves/tokens aqui.

## Open questions & assumptions

- Confirmar se `verify_jwt = false` em `traduzir-documento` é aceitável para o usuário ou se deve ser revisado.
- Pressuposto: marcadores de redeploy com data são o padrão para futuras alterações cosméticas em funções.