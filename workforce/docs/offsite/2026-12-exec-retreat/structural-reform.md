# 構造改革パッケージ（R10）— 夜間ループ

**出典:** Board 指示 6「構造改革はプロセス、ワークフロー、権限設計、新規スキル開発など、一貫性があって持続的な活動を構造的に解くこと」。これを受けた R10 室（議長 Camille。Mateo, Petra, Priya, Dario, Silas）の記録は [transcripts/board-r10-structure.md](transcripts/board-r10-structure.md)。ボードは 2026-12-21 に「Implement as PRs」と承認した。

R9 決議（夜の取引所ほか）を、号令がなくても回り続ける構造に落としたもの。軸は H（AI と人間の分業）のみで、V（エネルギー）は混ぜない。

## 1. プロセス — 夜の締めを唯一のトリガーにする

- 毎晩の締めでループが起動し、**持ち主と期日の付いた「票」**を出す。票とは、決定・沈黙・決済・責任移管の各記録を指す。
- 票の必須欄（持ち主・期日・決済行・反証テスト）が空なら、その票は出ない。最初は警告にとどめ、第4週から強制する。警告の件数は夜の板（attention-auction）の脚注欄に日次で残す。
- 強制化の前に、red 側の検査を置く。必須欄を1つ空にした票の fixture が gate-compiler で落ちること（落ちなければ CI を赤にする）を red case とする。強制化への切替日は第4週の初日（持ち主: Dario、Camille と合意）とし、red case が通っていなければ切り替えない。
- 同じ件が3回保留になったら、自動で一段上に昇格させる。黙って失効させることは禁止する。

## 2. ワークフロー — 新規スキル6本と、置き換える既存部品

| 新規スキル | 担当 | 出力 | 置き換える／再利用する既存部品 |
|---|---|---|---|
| `attention-auction` | Camille | 入札板・決定票 | attention-ledger（binding: camille）を置き換え、ledger-watch（binding: valeria・soledad）を完全性照合として統合。置換は板が1週間分の票を出し、ledger-watch の照合が通ってから |
| `binding-market` | Mateo | 配線（binding）の差分案 | cadence-forge の「足場化後は人が bind」段階。feed 3スキル（feed-post / feed-view / daily-research）に固定されている persona を入札者として配線し直す（2026-12-21 の agents-api 実測: 稼働 persona 80名、feed-post 75、feed-view 80、daily-research 75 の binding。R9 での「51名」は引用値で未検証） |
| `silence-bounty` | Petra | 沈黙票（持ち主のいない仕事・止まった仕事） | ops-accountability-watch の日次スイープ（binding: petra）。新ループが数日間、毎晩票を出したことを、板の日次の票件数で確認してから旧スイープを止める |
| `title-funeral` | Priya | 機能と責任の分離票 | 手作業の persona 棚卸し |
| `gate-compiler` | Dario | 「空欄なら落とす」規則の案 | red-team-audit（binding: rafael）と verification-sweep（binding: owen）のうち、検査部分だけを再利用。両 binding は存続し、gate-compiler 稼働後に重複する検査だけを移す（影響は ADR 0055 で確認） |
| `wallet-settle` | Silas | 決済票・計算量の枠 | running finance frame の手更新。賭けごとの原価列を tick ログと EXEC 行から組めることを、第1週の試算（Silas）で確認してから置き換える |

## 3. 権限設計

- **A（自律）:** 次を workforce が自分で行う。
  - 票・板・差分案・決済・枠の再配分・決定票の生成
  - R-rule 案の起草
  - 既存の persona×skill の追加と失効（ただし追加には、per-run の費用上限と月次の費用行を差分に必須とする。無い差分は自動適用せず Board 承認の行に回す。W-3「予算行のない binding は作らない」との整合は ADR 0053 で確定する）
  - 棚卸しと移管案の作成
- **Board 承認（Zone A・W-3・W-5）:** 次はボードの承認が要る。
  - 入札の重み、閾値と宛先規則、決済式の重み、gate-compiler 自身の判定基準の変更
  - W-3 の費用上限値の変更
  - persona 定義の削除・改名（W-5）
  - SKILL.md 本文の削除
  - W-3・W-5・Zone A に触れる新規 R-rule
- **運営者 B:**
  - 上限に近づいたときの決定票。「止める」「上限を上げる」の二択に、費用と撤退条件を付けて出す。
  - 契約・知財に触れる責任移管。外部弁護士の確認を経る。
- **L2 共通規則:** 持ち主・期日・決済行・反証テストのいずれかが空なら落とす（gate-compiler に一本化）。

## 4. ADR（5本、Proposed）

| ADR | 題目 | 起案 |
|---|---|---|
| 0052 | 夜間ループ：取引所の締めを唯一のトリガーとし、票は持ち主と期日を必須とする | Camille |
| 0053 | binding を宣言から獲得へ：配線は市場が決め、人格の同一性は Board が決める | Mateo |
| 0054 | 肩書きは葬る・責任は葬らない：責任票を宛先の唯一の源とする | Priya |
| 0055 | 規則は失効する：誰も止めていない関所は板に上がる | Dario |
| 0056 | 財布は夜に締める：決済行のない賭けは翌夜の枠を得ない | Silas |

## 5. 実装順序

| 週 | 内容 |
|---|---|
| 1 | 23スキルが一度も起動しない原因の切り分け（**済**、下記）。板と必須欄のゲートを警告で設置。binding-market は読み取りだけで稼働。原価列を組めるかの確認 |
| 2 | silence-bounty と wallet-settle を夜の締めに接続。binding-market は自動適用へ（Mateo 案。Camille 案は第3週で、未統一。第2週の開始までに Board か運営者が確定する。確定の起票と持ち主は Camille、期日は第2週の初日） |
| 3 | title-funeral は棚卸しのみ。機能と責任の両方に移管先が揃った肩書きだけを対象にする |
| 4 | 確認条件を満たした旧スキルから廃止。共通規則の強制化と、3回保留での自動昇格を L2 に置く |

## 6. 第1週の診断 — 23スキルはなぜ動かないか（2026-12-20、agents-api 実測。2026-12-21 に再確認）

**観測:** 名指しされた23スキルのうち22本は、どの persona にも binding がない。1本（legal-amendment-review-committee）だけに binding がある。binding の欠落が起動ゼロの**直接の原因**である。需要不足や、binding 以外の経路での起動は、この数では見えず未検証である（binding の件数だけでは「動いていない」ことまでは示せない）。

- **22本は binding がゼロ**だった。
  - article-draft, budget-runway-review, code-task-brief, dependabot-triage, discord-heartbeat（未確認: binding 以外の経路）, discord-ping（未確認: binding 以外の経路）, feed-health, hypothesis, issue-execute, market-research, pdm-charter（stale）, pdm-decompose, performance-refresh, plan-write, podcast-cast（未確認 (wf-podcast)）, podcast-rss（未確認 (wf-podcast)）, podcast-shownotes（未確認 (wf-podcast)）, podcast-synthesize（未確認 (wf-podcast)）, positioning-write, project-brief-pr, record-engagement（未確認: binding 以外の経路）, regulatory-situation-report
- **1本（legal-amendment-review-committee）**は、maya に project asp-cloud で binding されており、cron は `cron(0 10 2 1 * *)`（毎年1月2日 10:00 の意図と読める）である。EventBridge の cron は日・曜日のどちらかを `?` にする必要があるため、この式がそのまま発火できるかは未確認である（Hana が確認する）。今月に起動がなかったことは、年次の cron から整合するが、EXEC 行では未確認である。
- **未検証の点（検証手順）:**
  - podcast-* は pipeline 側（wf-podcast）から呼ばれている可能性がある。record-engagement・discord-ping・discord-heartbeat も binding 以外の経路があり得る。いずれも「未確認」とし、wf-podcast の呼び出し記録と EXEC 行で確かめる。
  - 「binding の欠落が原因」を確かめる最小の実験: 22本のうち1本（候補: feed-health）を1つの persona に binding し、次の wf-orchestrator-tick（2 時間おき）で起動するかを見る。起動すれば欠落が原因、しなければ別の原因を探す。この実験は Hana が第1週に行い、結果を板の脚注欄に残す。
  - 22本の「binding ゼロ」と「起動ゼロ」は同じ集合を指しており、現時点では相関である。
- **含意:** 「スキルを作れば誰かが配線する」という前提が崩れている可能性が高い。binding-market が埋めるのは、まさにこの穴である。
