# Guia de anotação

*Annotation guide for the human evaluation of evidence relevance and source support (in Portuguese, the language
of the annotators and of the material).*

Você vai avaliar o material que a Ecoa Saúde usou para checar alegações de saúde. São três planilhas. Faça a
anotação **sozinho(a)**: não converse com a outra pessoa anotadora sobre os itens até que as duas terminem.
**Não use ferramentas de IA** (ChatGPT, Claude, Gemini ou outras) para decidir os rótulos nem para escrever as
observações: a anotação serve justamente para comparar o que um modelo de linguagem fez com o julgamento de pessoas.

As planilhas não mostram o que o sistema achou de cada item. Julgue **só pelo texto que aparece na planilha**
(alegação checada, classificação, manchete, veículo e data). Não abra os links e não use o que você sabe sobre o
assunto: o sistema também só viu esse texto. Se ficar em dúvida, escolha a opção que parecer melhor e escreva a
dúvida na coluna `notes`.

Tempo estimado: de 2 a 3 horas no total.

## 1. Escopo (planilha `scope`)

Uma linha para cada alegação do conjunto de avaliação, com a classificação dada pela agência de checagem e o
rótulo de referência derivado dela (falso, enganoso ou verdadeiro).

| Coluna | Preencha com | Pergunta |
| --- | --- | --- |
| `health` | `sim` ou `nao` | A alegação é sobre saúde (doenças, vacinas, tratamentos, alimentação ligada à saúde, serviços de saúde)? |
| `label_ok` | `sim` ou `nao` | A classificação da agência corresponde ao rótulo de referência? Por exemplo, "Exagerado" corresponde a *enganoso*; "Falso" a *falso*. |

## 2. Relevância (planilha `relevance`)

Cada linha traz uma alegação e **um** item encontrado na busca: uma checagem de agência ou uma notícia.
Na coluna `label`, escreva:

| Rótulo | Quando usar |
| --- | --- |
| `mesma_alegacao` | O item trata da mesma alegação, ou de uma equivalente com outras palavras. |
| `relacionada` | O item trata do mesmo assunto e ajuda a avaliar a alegação, mas não a examina diretamente. |
| `irrelevante` | O item não ajuda a avaliar a alegação: é outro assunto, outro país ou outra época sem relação, ou só tem palavras em comum. |

Exemplos para a alegação *"Chá de alho com limão cura a gripe em um dia"*:

- Checagem: *"É falso que chá de alho cure a gripe" — classificação: Falso* → `mesma_alegacao`.
- Checagem: *"Vitamina C em altas doses não previne nem cura a gripe" — classificação: Falso* → `relacionada`.
- Notícia: *"Vírus mortal se espalha em hospitais da Ásia" (2018)* → `irrelevante`.

## 3. Sustentação (planilha `support`)

Cada linha traz um **motivo** que o sistema escreveu para justificar o veredito e os itens que ele citou como
fonte desse motivo (coluna `cited_sources`). Na coluna `label`, escreva:

| Rótulo | Quando usar |
| --- | --- |
| `sustentado` | Tudo o que o motivo afirma está nos itens citados ou decorre diretamente deles. |
| `parcial` | Parte do motivo está nos itens citados, mas há afirmações (datas, números, nomes, conclusões) que não estão neles. |
| `nao_sustentado` | Os itens citados não dizem o que o motivo afirma, ou dizem o contrário. |

Exemplo: o motivo *"A Agência X classificou como falsa, em 02/11/2026, a alegação de que chá de alho cura a
gripe"*, citando a checagem *"É falso que chá de alho cure a gripe" (Agência X, 02/11/2026) — Falso*, é
`sustentado`. Se o motivo dissesse também que *"a OMS recomenda a vacina anual"* e nenhum item citado falasse
disso, seria `parcial`.

## Depois de terminar

Salve as três planilhas sem mudar as colunas nem a ordem das linhas e envie os arquivos. As duas anotações serão
comparadas pelo coeficiente kappa de Cohen; as divergências não serão corrigidas depois.
