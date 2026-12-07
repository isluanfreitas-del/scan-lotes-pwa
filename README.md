# ScanLotes PWA

Aplicação web progressiva (HTML, CSS e JavaScript puro) otimizada para iOS (**Adicionar à Tela de Início**), voltada para digitalização rápida em lotes sequenciais de documentos e geração 100% local de PDF comprimido.

## Recursos

- **Visual minimalista com efeito glass suave** em tons de cinza claro, cantos arredondados e ícones em SVG puro.
- **Lotes sequenciais**: identificador editável (`Lote_01`, `Lote_02`…), histórico textual dos lotes enviados no dia e opção manual de zerar o contador.
- **Câmera contínua (`getUserMedia`)**: câmera traseira (`environment`, ideal `1920x1080`), atributos `playsinline` e `muted`, captura rápida sem fechar a câmera, feedback visual instantâneo e botão de lanterna quando suportado.
- **Importação múltipla da galeria** com processamento imediato via Canvas e limpeza de memória após cada imagem.
- **Três perfis de compressão com estimativa em MB em tempo real**:
  - **Alto**: lado maior `1500px`, escala de cinza com leve aumento de contraste, JPEG `0.62`.
  - **Básico**: lado maior `1800px`, colorido, JPEG `0.72`.
  - **Baixo**: lado maior `2200px`, colorido, JPEG `0.82`.
- **Grade interativa**: numeração sequencial, girar `90°`, excluir, visualização em tela cheia e arrastar para reordenar (toque e mouse).
- **Persistência local em IndexedDB** (armazenamento separado de miniaturas e variantes para baixo uso de memória no iOS).
- **Geração local de PDF via `pdf-lib`** adaptando orientação (vertical ou horizontal) a cada foto e exportação via **Web Share API** com fallback para download direto (`Lote_01_AAAA-MM-DD.pdf`).

## Publicação no GitHub Pages

1. Crie um repositório no GitHub e envie todos os arquivos desta pasta para a branch `main`.
2. Acesse **Settings → Pages** no repositório.
3. Em **Build and deployment**, selecione **Deploy from a branch**, branch `main`, pasta `/ (root)` e clique em **Save**.
4. Abra o link `https://<seu-usuario>.github.io/<repositorio>/` no Safari do iPhone.
5. Toque no botão **Compartilhar** do Safari e selecione **Adicionar à Tela de Início**.

> Nota: no iOS Safari, o acesso à câmera (`getUserMedia`) exige HTTPS — o GitHub Pages já fornece HTTPS automaticamente.
