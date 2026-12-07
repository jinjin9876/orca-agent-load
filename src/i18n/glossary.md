# Translation glossary

The word list each translation was written with, one section per language. The same concept always uses the same word inside a language. English (`src/i18n/en/`) is the source; Korean is a hand-made translation kept in sync by the tests.

After two independent reviews (a second model re-read every language against English and measured the screens at 300 px), some words differ from the tables below. The text in `src/i18n/<language>/` is the truth; these are the main differences:

- Tool/plugin "update" and "refresh the panel" are different words everywhere (ja: アップデート / 更新, de: Update / Aktualisieren, it: Aggiorna strumento / Aggiorna, es: Poner al día / Actualizar).
- fr: "file automatique" in sentences, "file auto" on the two narrow buttons; "Cède" (yielding badge), "Deviné" (guess), "test d’interface" (UI test), "Placer dans la Corbeille".
- de: "Belastet" (busy badge), "Mac am Limit" (tight Mac), units "min" / "h" with a narrow no-break space (U+202F).
- es: "Por responder" (needs reply), "Duración" (run time), "Panel abierto" (while open), "Reducir prioridad", "Detener", "Eliminable".
- it: "Da rispondere" (needs reply), "Durata" (run time), "Rimovibili".
- zh-CN: Android emulators and iOS simulators have different names ("{name} Android模拟器", "{name} iOS模拟器"); minutes are "分" in narrow columns.
- ja: "UIテスト" everywhere (not 画面テスト), "ストレージ" for the Storage tab.


# Japanese (ja) glossary

Style: です・ます (guidance as 「〜してください」「〜できませんでした」). Short buttons and headings are nouns. Plurals use only `X.other`. Quotes are 「」, brackets full-width （）.

| English | Japanese | Where |
|---|---|---|
| bot | ボット | everywhere |
| worktree / work folder | 作業フォルダ | everywhere |
| slot / seat | スロット | Queue tab, help, setup |
| slot sharing | スロット共有 | setup box |
| auto-queue | 自動待機 | setup box, help |
| the check (slot check) | スロット確認 | Queue, setup, help |
| queue / waiting (tab) | 待機 | tab name, state |
| line up | 並ぶ | queuing |
| line (per type) | 待機列 | line per kind |
| unattended run | ヘッドレス実行 | unattended runs |
| quick lane | クイックレーン | everywhere |
| emulator | エミュレータ | everywhere |
| simulator | シミュレータ | everywhere |
| build | ビルド | everywhere |
| UI test | UIテスト | everywhere |
| worker agent | ワーカーエージェント | everywhere |
| headless run | ヘッドレス実行 | everywhere |
| busy (Mac) | 高負荷 | header, notes |
| free (Mac) | 余裕あり | header |
| yielding | 譲り中 | process mark |
| estimate / guess | 見積もり / 推定 | time guess / owner guess |
| paused | 一時停止 | everywhere |
| lowered (priority) | 優先度低（badge）/ 優先度を下げる（action） | process mark and button |
| force stop | 強制終了 | button and confirmation |
| project | プロジェクト | everywhere |
| job | ジョブ | everywhere |
| owner | 所有者 | everywhere |
| Needs reply | 返信待ち | state |
| Working / Done | 作業中 / 完了 | state |
| Storage (tab) | ストレージ | Storage tab |
| Trash | ゴミ箱 | Storage tab |
| Agent Load | Agent Load | product name, never translated |
| Scan | スキャン | Storage tab |

# Glossaire fr (Agent Load)

Registre : vous. Phrases d’instruction = impératif en vous (« Appuyez sur Actualiser »). Boutons/étiquettes = infinitif (« Arrêter », « Activer »). Apostrophe ’ (U+2019). Espace insécable ( ) avant : ; ? ! % et à l’intérieur de « » ; entre nombre et unité (5 min, 3 Go). Pluriel : one (0 et 1) / other.

| Anglais | Français | Où |
|---|---|---|
| bot | bot | partout |
| worktree / work folder | dossier de travail | space, setup, controls |
| slot / seat | emplacement | wait, help, setup |
| queue (tab) | Attente | onglet |
| line up / queue (verb) | se mettre en file / file d’attente | wait, help |
| auto-queue | file automatique | setup, help |
| slot sharing | partage d’emplacements | setup, wait |
| check (gate) | vérification | wait, help |
| waiting (jobs) | en attente / demande en attente | wait |
| place (waiting) | demande | common.tab.waiting, wait.now.places |
| job | tâche | work, controls, wait |
| owner | propriétaire | now, controls, common |
| guess | supposé (propriétaire) / estimation (valeur, durée) | common, now, wait |
| estimate | estimation | wait |
| busy | occupé | now, wait |
| free | libre | now |
| yielding | en retrait | now |
| paused | en pause | now, controls |
| lowered (priority) | réduite | now, controls |
| force stop | Forcer l’arrêt | controls |
| stop | Arrêter | controls |
| emulator | émulateur | partout |
| simulator | simulateur | partout |
| build | compilation (build pour Gradle/Xcode : « compilation ») | common, wait |
| UI test | test d’interface | common, wait |
| headless run | exécution sans écran | common, wait |
| worker agent | agent de travail | common, wait, controls |
| quick lane | voie rapide | wait, help |
| project | projet | partout |
| branch | branche | space |
| Trash | Corbeille | space |
| refresh | Actualiser | partout |
| backup | sauvegarde | setup |
| tool | outil | setup |
| turn on / off | Activer / Désactiver | setup |
| remove | Retirer (outil) / supprimer (fichiers) | setup, space |
| Units | s, min, h, j ; Go, Mo ; % | common |

# Glossar Deutsch (de)

Ton: Sie-Form. Knöpfe, Überschriften und Tabs als Substantiv oder Infinitiv ("Aktualisieren", "Anhalten"); Sätze, die zu etwas auffordern, als höflicher Imperativ mit Sie ("Drücken Sie erneut."). Kurze Wörter statt langer Komposita (Panel 300 px). Plural: one/other. Einheiten: `{n} s`, `{n} Min`, `{n} Std`, `{n} T`, `{n} GB`, `{n} MB`.

| Englisch | Deutsch | Verwendung |
|---|---|---|
| bot | Bot (Pl. Bots) | überall |
| worktree / work folder | Arbeitsordner | Speicher-Tab, Jobs |
| slot / seat | Slot (Pl. Slots) | Warten-Tab, Hilfe |
| line up / queue (verb) | einreihen, sich anstellen | "in der Schlange" |
| queue (tab) | Warten | Tab-Name |
| waiting | wartend / Wartende | |
| place (waiting entry) | Eintrag (Pl. Einträge) | wait.now.places |
| quick lane | Expressspur | |
| emulator | Emulator | |
| simulator | Simulator | |
| build | Build (Pl. Builds) | |
| UI test | UI-Test | |
| headless run | Headless-Lauf | |
| worker agent | Worker-Agent | |
| busy (Mac) | ausgelastet | |
| tight (Mac) | knapp | |
| yielding | Gibt nach | Badge |
| lowered | Gesenkt | Badge, Priorität |
| paused | Pausiert | |
| pause / resume | Pausieren / Fortsetzen | Knöpfe |
| stop | Stoppen | |
| force stop | Sofort stoppen | |
| estimate | Schätzung | |
| guess | Vermutung | |
| project | Projekt | |
| job | Job (Pl. Jobs) | |
| owner | Besitzer | |
| memory (RAM) | RAM | Metrik; Datenträger heißt "Speicher" |
| storage (tab) | Speicher | Tab, Platzfreigabe |
| remove / delete | Entfernen / Löschen | |
| Trash | Papierkorb | macOS |
| cache | Cache | |
| refresh | Aktualisieren | |
| work log (wait log) | Warteprotokoll | |
| auto-queue | Auto-Warteschlange | |
| slot sharing | Slot-Verteilung | Tool-Name im Setup |
| priority | Priorität | |
| order | Reihenfolge | |
| backup | Backup | |

# Spanish (es) glossary

Style: neutral Spanish with tú throughout (imperatives "Pulsa", "Elige"; button names in the infinitive "Pausar"), impersonal explanations ("No se pudo...", "Se detiene..."). No usted or vosotros. Quotes «…», decimal comma (0,1), units `{n}s` `{n}min` `{n}h` `{n}d` `{n} GB` `{n} MB`.

| English | Spanish | Where |
|---|---|---|
| bot | bot / bots | everywhere |
| worktree / work folder | carpeta de trabajo | Queue, Storage, Jobs |
| slot / seat | plaza / plazas | Queue tab, help |
| Slot sharing | Reparto de plazas | setup box |
| queue (tab, line) / line up | Cola / ponerse en cola | tab, queue help |
| quick lane | Carril rápido | everywhere |
| waiting / wait | En espera / esperar | Queue |
| emulator | emulador | everywhere |
| simulator | simulador | everywhere |
| build | compilación | everywhere |
| UI test | prueba de IU | everywhere |
| busy / free | Ocupado / Libre | Now tab header |
| yielding | Cediendo | Now tab |
| estimate | estimación | Queue |
| guess (owner guessed) | Supuesto / suponer | Now, controls |
| paused | En pausa / pausado | controls |
| lowered (priority) | Reducida / reducir prioridad | controls |
| Force stop | Forzar detención | controls |
| Stop worker | Detener worker | controls |
| project | proyecto | everywhere |
| job | tarea | Jobs tab, help |
| owner | propietario | Now, controls |
| worker agent | agente worker | everywhere |
| headless run | ejecución sin pantalla | everywhere |
| Needs reply | Espera respuesta | state |
| Storage (tab) / Storage (title) | Espacio / Almacenamiento | Storage tab |
| Trash | Papelera | Storage tab |
| branch | rama | Storage tab |
| Scan | Escanear | Storage tab |

# Glossario italiano (cartella it)

Tono: tu (imperativo per i pulsanti e le istruzioni, "Premi Aggiorna"; messaggi di stato in forma impersonale, "Impossibile leggere..."). Apostrofo sempre ’ (U+2019). Virgolette dentro i testi: “ ”. Plurale: solo one e other.

| Inglese | Italiano | Dove |
|---|---|---|
| bot | bot | ovunque (invariabile) |
| worktree / work folder | cartella di lavoro | work, space, controls |
| slot / seat | slot (invariabile) | wait, setup, help |
| queue / line up | coda / mettersi in coda | tab Coda, help |
| waiting (in coda) | in attesa | wait, common |
| place (posto nella coda) | posto / posti | wait.now.places |
| busy | occupato (Mac occupato) | now, wait |
| free | libero | now |
| yielding | Cede CPU | now.proc |
| estimate | stima | wait |
| guess | ipotesi / ipotizzato | common.guess |
| paused | in pausa | now, controls |
| lowered (priority) | abbassata | now, controls |
| force stop | arresto forzato | controls |
| stop | interrompi | controls |
| project | progetto | ovunque |
| job | attività | tab Attività, work, controls |
| owner | proprietario | now, controls |
| emulator / simulator | emulatore / simulatore | ovunque |
| build | build (invariabile) | ovunque |
| UI test | test UI | wait, common |
| worker agent | agente worker | ovunque |
| headless run | esecuzione headless | ovunque |
| quick lane | corsia rapida | ovunque |
| slot sharing | condivisione slot | setup |
| auto-queue | coda automatica | setup, help |
| Storage (tab) | Spazio | space |
| Trash | Cestino | space |
| panel | pannello | ovunque |
| refresh | Aggiorna | ovunque |
| tool (slot sharing tool) | strumento | setup |
| Now / Queue / Jobs tabs | Adesso / Coda / Attività | common.tab |

# Simplified Chinese (zh-CN) glossary

Style: simplified characters and mainland software words (文件夹, 终端, 废纸篓), neutral tone (no 您; commands are a bare verb, e.g. 刷新, and 按下 rather than 点按), full-width punctuation (，。：；（）), no space between Chinese and Latin letters or digits, plurals use the bare key `X` (like Korean).

| English | Chinese | Where |
|---|---|---|
| bot | 机器人 | everywhere |
| worktree / work folder | 工作文件夹 | work folders |
| slot / seat | 名额 | slots, "名额已满", "名额数" |
| Slot sharing | 名额共享 | box name; the tool is "名额共享工具" |
| queue / line up / waiting line | 排队 | tab name "排队", verb "排队" |
| Auto-queue | 自动排队 | the hook feature |
| order / start order | 顺序 / 启动顺序 | |
| emulator | 模拟器 | Android emulator |
| simulator | iOS模拟器 | only `common.simulator`; "模拟器" when a sentence means both |
| build | 构建 | |
| UI test / screen test | 界面测试 | |
| Quick lane | 快速通道 | |
| waiting | 等待 | |
| Needs reply | 待回复 | |
| busy / Busy | 繁忙 | |
| Free | 空闲 | |
| yielding | 让出 | tag "让出中" |
| estimate | 预估 | |
| guess | 推测 | the "Guess" tag = 推测 |
| paused | 已暂停 | |
| lowered | 已降低 | priority lowered (buttons "降低优先级", "恢复优先级") |
| stop | 停止 | |
| force stop | 强制停止 | |
| project | 项目 | |
| job | 任务 | tab name "任务" |
| owner | 归属 | "归属未知", "归属者" |
| agent | 代理 | "AI代理" |
| worker agent | 工作代理 | |
| headless run | 无人值守运行 | same word as 'unattended runs' |
| Godot headless | Godot无头模式 | Godot without a window (a different meaning) |
| Trash | 废纸篓 | the macOS Trash |
| Storage / Space tab | 存储 | one word for both English spellings |
| tab | 标签页 | |
| pull request | 拉取请求 | |
| tool | 工具 | |
| cache | 缓存 | |
| refresh | 刷新 | |
| settings | 设置 | |
| the check (gate) | 检查 | "直接调用检查" |
