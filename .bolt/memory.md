# Project memory

## Product intent & audience

- Projeto Node.js/Vite + React (vite-react) com Supabase Edge Functions (`supabase/functions/processar-noticia` e `supabase/functions/traduzir-documento`) para processamento/tradução de conteúdo.

## Brand personality & voice

- (nada inferido além do definido em `.bolt/prompt`)

## Visual design & UX direction

- Stack UI: JSX + Tailwind CSS, React hooks, lucide-react para ícones/logos (ver `.bolt/prompt`; não instalar pacotes extras de UI/ícones sem necessidade).

## Decisions, constraints & rationale

- Edge functions usam Anthropic (`ANTHROPIC_API_KEY` + `npm:@anthropic-ai/sdk@1.22.0`); migração a partir de Tess concluída (nenhum arquivo contém mais `TESS_API_KEY`).
- `verify_jwt = true` agora em `traduzir-documento` (em `supabase/config.toml`), resolvida a dúvida anterior; função re-deployada com verificação JWT ativa. O app já envia a anon key no header `Authorization`, então as chamadas continuam válidas. `processar-noticia` permanece intocada.
- Deploy de config-only: a ferramenta só detecta mudança se o código-fonte mudar; padrão é atualizar o comentário de redeployment (ex.: marcador com data) na própria função afetada, sem alterar lógica.
- Regras do usuário para deploys: alterações mínimas/cosméticas apenas, não tocar em outros arquivos, preservar `verify_jwt` como está em cada função; se a verificação de estado não bater, PARAR e avisar sem editar nem fazer deploy.
- Autenticação via chaves de API referenciadas em código; segredos devem ficar em armazenamento seguro — nunca registrar valores de chaves/tokens aqui.

## Open questions & assumptions

- Pressuposto: marcadores de redeploy com data permanecem o padrão para futuras alterações cosméticas ou de configuração em funções.