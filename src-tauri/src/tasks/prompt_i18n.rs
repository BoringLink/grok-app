//! Localized copy of a task session's opening prompt: the first turn the
//! host sends to a session it started for (or assigned to) a task.
//!
//! The host delivers that turn itself, so this copy cannot come from
//! `src/i18n/`. Catalogs follow `docs/llm-wiki/i18n.md`: one entry per id in
//! `tray_i18n::Locale`, English as the authority. Placeholders: `{key}`
//! (`T-12`), `{title}`, `{branch}` (the task branch) and `{base}` (the main
//! checkout branch it started from). Tool names, statuses and `review`
//! values are protocol words and stay in English in every locale.

use crate::tray_i18n::Locale;

/// One piece of the opening prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptKey {
    /// `[Task] T-12 Add login` — first line.
    Header,
    /// The claim is already done; do not claim again.
    Claimed,
    /// The session's own worktree and branch (omitted without a worktree).
    Worktree,
    /// Which task tools to use.
    Tools,
    /// How to finish: review, land, done with `started`.
    Finish,
}

/// Template for `key` in `lang`; English when the locale has no entry.
pub fn t(lang: &str, key: PromptKey) -> &'static str {
    match (Locale::parse(lang), key) {
        // de
        (Locale::De, PromptKey::Header) => "[Aufgabe] {key} {title}",
        (Locale::De, PromptKey::Claimed) => "{key} ist bereits für diese Sitzung beansprucht – rufe task_claim nicht auf.",
        (Locale::De, PromptKey::Worktree) => "Du arbeitest in einem eigenen Git-Worktree auf dem Branch {branch}, erstellt von {base}. Committe auf diesem Branch; wechsle nicht den Branch und ändere den Haupt-Checkout nicht.",
        (Locale::De, PromptKey::Tools) => "Aufgaben-Tools: task_get (Details), task_update (Status, Abschluss), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::De, PromptKey::Finish) => "Ablauf: 1) Erledige die Arbeit – Schritte sind dein eigener Plan, keine neuen Aufgaben. 2) Setze {key} auf in_review. 3) Lass einen Reviewer-Subagenten deine Änderungen prüfen und behebe Funde, bis er sauber zurückkommt. 4) Merge den Basis-Branch in deinen Branch, committe und lande ihn mit task_land. 5) Starte mit task_start_session eine Sitzung für jede Aufgabe, die dadurch bereit wird (task_get → unblocksOnDone). 6) Schließe mit task_update ab: status done, review \"passed\" und started: [die gestarteten Schlüssel] ([] wenn keine).",

        // es
        (Locale::Es, PromptKey::Header) => "[Tarea] {key} {title}",
        (Locale::Es, PromptKey::Claimed) => "{key} ya está reclamada para esta sesión: no llames a task_claim.",
        (Locale::Es, PromptKey::Worktree) => "Trabajas en tu propio worktree de git en la rama {branch}, creada desde {base}. Haz commit en esta rama; no cambies de rama ni toques el checkout principal.",
        (Locale::Es, PromptKey::Tools) => "Herramientas de tareas: task_get (detalles), task_update (estado, cierre), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::Es, PromptKey::Finish) => "Flujo: 1) Haz el trabajo; los pasos son tu propio plan, no tareas nuevas. 2) Pon {key} en in_review. 3) Ejecuta un subagente Reviewer sobre tus cambios y corrige lo que encuentre hasta que salga limpio. 4) Fusiona la rama base en tu rama, haz commit e intégrala con task_land. 5) Inicia con task_start_session una sesión para cada tarea que quede lista (task_get → unblocksOnDone). 6) Cierra con task_update: status done, review \"passed\" y started: [las claves iniciadas] ([] si ninguna).",

        // fil
        (Locale::Fil, PromptKey::Header) => "[Gawain] {key} {title}",
        (Locale::Fil, PromptKey::Claimed) => "Na-claim na ang {key} para sa session na ito — huwag tawagin ang task_claim.",
        (Locale::Fil, PromptKey::Worktree) => "Nagtatrabaho ka sa sarili mong git worktree sa branch na {branch}, ginawa mula sa {base}. Mag-commit sa branch na ito; huwag lumipat ng branch at huwag galawin ang pangunahing checkout.",
        (Locale::Fil, PromptKey::Tools) => "Mga tool ng gawain: task_get (detalye), task_update (status, pagtatapos), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::Fil, PromptKey::Finish) => "Daloy: 1) Gawin ang trabaho — ang mga hakbang ay sarili mong plano, hindi bagong gawain. 2) Itakda ang {key} sa in_review. 3) Magpatakbo ng Reviewer subagent sa mga pagbabago mo at ayusin ang nakita nito hanggang malinis. 4) I-merge ang base branch sa branch mo, mag-commit, at i-land ito gamit ang task_land. 5) Magsimula ng session gamit ang task_start_session para sa bawat gawaing magiging ready (task_get → unblocksOnDone). 6) Tapusin gamit ang task_update: status done, review \"passed\" at started: [mga sinimulang key] ([] kung wala).",

        // fr
        (Locale::Fr, PromptKey::Header) => "[Tâche] {key} {title}",
        (Locale::Fr, PromptKey::Claimed) => "{key} est déjà réclamée pour cette session : n'appelle pas task_claim.",
        (Locale::Fr, PromptKey::Worktree) => "Tu travailles dans ton propre worktree git sur la branche {branch}, créée depuis {base}. Committe sur cette branche ; ne change pas de branche et ne touche pas au checkout principal.",
        (Locale::Fr, PromptKey::Tools) => "Outils de tâches : task_get (détails), task_update (statut, clôture), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::Fr, PromptKey::Finish) => "Déroulé : 1) Fais le travail — les étapes sont ton propre plan, pas de nouvelles tâches. 2) Passe {key} en in_review. 3) Lance un sous-agent Reviewer sur tes changements et corrige ce qu'il trouve jusqu'à ce qu'il revienne propre. 4) Fusionne la branche de base dans ta branche, committe, puis intègre-la avec task_land. 5) Démarre avec task_start_session une session pour chaque tâche qui devient prête (task_get → unblocksOnDone). 6) Termine avec task_update : status done, review \"passed\" et started : [les clés démarrées] ([] si aucune).",

        // id
        (Locale::Id, PromptKey::Header) => "[Tugas] {key} {title}",
        (Locale::Id, PromptKey::Claimed) => "{key} sudah diklaim untuk sesi ini — jangan panggil task_claim.",
        (Locale::Id, PromptKey::Worktree) => "Kamu bekerja di worktree git milikmu sendiri pada branch {branch}, dibuat dari {base}. Commit di branch ini; jangan pindah branch dan jangan ubah checkout utama.",
        (Locale::Id, PromptKey::Tools) => "Alat tugas: task_get (detail), task_update (status, penyelesaian), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::Id, PromptKey::Finish) => "Alur: 1) Kerjakan pekerjaannya — langkah-langkah adalah rencanamu sendiri, bukan tugas baru. 2) Set {key} ke in_review. 3) Jalankan subagen Reviewer pada perubahanmu dan perbaiki temuannya sampai bersih. 4) Merge branch dasar ke branch-mu, commit, lalu land dengan task_land. 5) Mulai sesi dengan task_start_session untuk setiap tugas yang menjadi siap (task_get → unblocksOnDone). 6) Selesaikan dengan task_update: status done, review \"passed\" dan started: [kunci yang dimulai] ([] jika tidak ada).",

        // it
        (Locale::It, PromptKey::Header) => "[Attività] {key} {title}",
        (Locale::It, PromptKey::Claimed) => "{key} è già rivendicata per questa sessione: non chiamare task_claim.",
        (Locale::It, PromptKey::Worktree) => "Lavori nel tuo worktree git sul branch {branch}, creato da {base}. Fai commit su questo branch; non cambiare branch e non toccare il checkout principale.",
        (Locale::It, PromptKey::Tools) => "Strumenti attività: task_get (dettagli), task_update (stato, chiusura), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::It, PromptKey::Finish) => "Flusso: 1) Svolgi il lavoro: i passaggi sono il tuo piano, non nuove attività. 2) Porta {key} a in_review. 3) Esegui un subagente Reviewer sulle modifiche e correggi ciò che trova finché non torna pulito. 4) Unisci il branch base nel tuo branch, fai commit e integralo con task_land. 5) Avvia con task_start_session una sessione per ogni attività che diventa pronta (task_get → unblocksOnDone). 6) Chiudi con task_update: status done, review \"passed\" e started: [le chiavi avviate] ([] se nessuna).",

        // ja
        (Locale::Ja, PromptKey::Header) => "[タスク] {key} {title}",
        (Locale::Ja, PromptKey::Claimed) => "{key} はこのセッションで既に claim 済みです。task_claim は呼ばないでください。",
        (Locale::Ja, PromptKey::Worktree) => "専用の git worktree で作業します。ブランチは {branch}（{base} から作成）。このブランチにコミットし、ブランチの切り替えやメインのチェックアウトの変更はしないでください。",
        (Locale::Ja, PromptKey::Tools) => "タスクツール: task_get（詳細）、task_update（ステータス・完了）、task_land、task_start_session、task_list、task_create、task_release。",
        (Locale::Ja, PromptKey::Finish) => "進め方: 1) 作業を行う（手順は自分の計画であり、新しいタスクにはしない）。2) {key} を in_review にする。3) Reviewer サブエージェントで変更をレビューし、指摘がなくなるまで直す。4) ベースブランチを自分のブランチにマージしてコミットし、task_land で land する。5) これで ready になるタスク（task_get → unblocksOnDone）それぞれに task_start_session でセッションを開始する。6) task_update で完了する: status done、review \"passed\"、started: [開始したキー]（なければ []）。",

        // ko
        (Locale::Ko, PromptKey::Header) => "[작업] {key} {title}",
        (Locale::Ko, PromptKey::Claimed) => "{key}은(는) 이미 이 세션에 claim되어 있습니다. task_claim을 호출하지 마세요.",
        (Locale::Ko, PromptKey::Worktree) => "전용 git worktree의 {branch} 브랜치에서 작업합니다({base}에서 생성). 이 브랜치에 커밋하고, 브랜치를 바꾸거나 메인 체크아웃을 건드리지 마세요.",
        (Locale::Ko, PromptKey::Tools) => "작업 도구: task_get(상세), task_update(상태, 완료), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::Ko, PromptKey::Finish) => "진행: 1) 작업을 수행합니다. 단계는 자신의 계획이며 새 작업이 아닙니다. 2) {key}를 in_review로 설정합니다. 3) Reviewer 하위 에이전트로 변경을 검토하고 지적이 없어질 때까지 고칩니다. 4) 기본 브랜치를 내 브랜치에 병합하고 커밋한 뒤 task_land로 land합니다. 5) 이로써 ready가 되는 각 작업(task_get → unblocksOnDone)에 task_start_session으로 세션을 시작합니다. 6) task_update로 마칩니다: status done, review \"passed\", started: [시작한 키] (없으면 []).",

        // pt-BR
        (Locale::PtBr, PromptKey::Header) => "[Tarefa] {key} {title}",
        (Locale::PtBr, PromptKey::Claimed) => "{key} já foi reivindicada para esta sessão — não chame task_claim.",
        (Locale::PtBr, PromptKey::Worktree) => "Você trabalha no seu próprio worktree git na branch {branch}, criada a partir de {base}. Faça commit nesta branch; não troque de branch nem mexa no checkout principal.",
        (Locale::PtBr, PromptKey::Tools) => "Ferramentas de tarefas: task_get (detalhes), task_update (status, conclusão), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::PtBr, PromptKey::Finish) => "Fluxo: 1) Faça o trabalho — os passos são o seu próprio plano, não novas tarefas. 2) Mude {key} para in_review. 3) Rode um subagente Reviewer nas suas mudanças e corrija o que ele encontrar até voltar limpo. 4) Faça merge da branch base na sua branch, faça commit e integre com task_land. 5) Inicie com task_start_session uma sessão para cada tarefa que ficar pronta (task_get → unblocksOnDone). 6) Conclua com task_update: status done, review \"passed\" e started: [as chaves iniciadas] ([] se nenhuma).",

        // ru
        (Locale::Ru, PromptKey::Header) => "[Задача] {key} {title}",
        (Locale::Ru, PromptKey::Claimed) => "{key} уже закреплена за этой сессией — не вызывай task_claim.",
        (Locale::Ru, PromptKey::Worktree) => "Ты работаешь в собственном git worktree на ветке {branch}, созданной от {base}. Коммить в эту ветку; не переключай ветки и не трогай основной checkout.",
        (Locale::Ru, PromptKey::Tools) => "Инструменты задач: task_get (подробности), task_update (статус, завершение), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::Ru, PromptKey::Finish) => "Порядок: 1) Сделай работу — шаги это твой собственный план, а не новые задачи. 2) Переведи {key} в in_review. 3) Запусти субагента Reviewer на своих изменениях и исправляй замечания, пока он не вернётся без них. 4) Слей базовую ветку в свою, закоммить и влей через task_land. 5) Запусти через task_start_session сессию для каждой задачи, которая станет готовой (task_get → unblocksOnDone). 6) Заверши через task_update: status done, review \"passed\" и started: [запущенные ключи] ([] если нет).",

        // ta
        (Locale::Ta, PromptKey::Header) => "[பணி] {key} {title}",
        (Locale::Ta, PromptKey::Claimed) => "{key} ஏற்கனவே இந்த அமர்வுக்கு claim செய்யப்பட்டுள்ளது — task_claim ஐ அழைக்க வேண்டாம்.",
        (Locale::Ta, PromptKey::Worktree) => "நீங்கள் உங்கள் சொந்த git worktree இல் {branch} கிளையில் வேலை செய்கிறீர்கள் ({base} இலிருந்து உருவாக்கப்பட்டது). இந்தக் கிளையில் commit செய்யுங்கள்; கிளையை மாற்றவோ முதன்மை checkout ஐத் தொடவோ வேண்டாம்.",
        (Locale::Ta, PromptKey::Tools) => "பணிக் கருவிகள்: task_get (விவரங்கள்), task_update (நிலை, நிறைவு), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::Ta, PromptKey::Finish) => "வழிமுறை: 1) வேலையைச் செய்யுங்கள் — படிகள் உங்கள் சொந்தத் திட்டம், புதிய பணிகள் அல்ல. 2) {key} ஐ in_review ஆக அமைக்கவும். 3) உங்கள் மாற்றங்களில் Reviewer துணை முகவரை இயக்கி, அது சுத்தமாக வரும் வரை கண்டவற்றைச் சரிசெய்யுங்கள். 4) அடிப்படைக் கிளையை உங்கள் கிளையில் merge செய்து commit செய்த பின், task_land மூலம் land செய்யுங்கள். 5) இதனால் தயாராகும் ஒவ்வொரு பணிக்கும் (task_get → unblocksOnDone) task_start_session மூலம் அமர்வைத் தொடங்குங்கள். 6) task_update மூலம் முடிக்கவும்: status done, review \"passed\" மற்றும் started: [தொடங்கிய விசைகள்] (இல்லையெனில் []).",

        // tr
        (Locale::Tr, PromptKey::Header) => "[Görev] {key} {title}",
        (Locale::Tr, PromptKey::Claimed) => "{key} bu oturum için zaten üstlenildi — task_claim çağırma.",
        (Locale::Tr, PromptKey::Worktree) => "Kendi git worktree'inde {base} üzerinden oluşturulan {branch} dalında çalışıyorsun. Bu dala commit et; dal değiştirme ve ana checkout'a dokunma.",
        (Locale::Tr, PromptKey::Tools) => "Görev araçları: task_get (ayrıntılar), task_update (durum, bitirme), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::Tr, PromptKey::Finish) => "Akış: 1) İşi yap — adımlar kendi planındır, yeni görev değildir. 2) {key} görevini in_review yap. 3) Değişikliklerinde bir Reviewer alt ajanı çalıştır ve temiz dönene kadar bulduklarını düzelt. 4) Temel dalı kendi dalına birleştir, commit et ve task_land ile land et. 5) Bununla hazır hale gelen her görev için (task_get → unblocksOnDone) task_start_session ile oturum başlat. 6) task_update ile bitir: status done, review \"passed\" ve started: [başlatılan anahtarlar] (yoksa []).",

        // uk
        (Locale::Uk, PromptKey::Header) => "[Завдання] {key} {title}",
        (Locale::Uk, PromptKey::Claimed) => "{key} уже закріплене за цією сесією — не викликай task_claim.",
        (Locale::Uk, PromptKey::Worktree) => "Ти працюєш у власному git worktree на гілці {branch}, створеній від {base}. Коміть у цю гілку; не перемикай гілки й не чіпай основний checkout.",
        (Locale::Uk, PromptKey::Tools) => "Інструменти завдань: task_get (подробиці), task_update (статус, завершення), task_land, task_start_session, task_list, task_create, task_release.",
        (Locale::Uk, PromptKey::Finish) => "Порядок: 1) Зроби роботу — кроки це твій власний план, а не нові завдання. 2) Переведи {key} в in_review. 3) Запусти субагента Reviewer на своїх змінах і виправляй зауваження, доки він не повернеться без них. 4) Злий базову гілку у свою, закоміть і влий через task_land. 5) Запусти через task_start_session сесію для кожного завдання, що стане готовим (task_get → unblocksOnDone). 6) Заверши через task_update: status done, review \"passed\" і started: [запущені ключі] ([] якщо немає).",

        // zh
        (Locale::Zh, PromptKey::Header) => "[任务] {key} {title}",
        (Locale::Zh, PromptKey::Claimed) => "{key} 已为本会话认领，不要再调用 task_claim。",
        (Locale::Zh, PromptKey::Worktree) => "你在自己的 git worktree 中工作，分支 {branch}，基于 {base} 创建。在这个分支上提交；不要切换分支，也不要改动主检出。",
        (Locale::Zh, PromptKey::Tools) => "任务工具：task_get（详情）、task_update（状态、完成）、task_land、task_start_session、task_list、task_create、task_release。",
        (Locale::Zh, PromptKey::Finish) => "流程：1) 完成工作——步骤是你自己的计划，不要建成新任务。2) 把 {key} 设为 in_review。3) 运行 Reviewer 子代理审查你的改动，修复发现的问题直到审查通过。4) 把基础分支合并进你的分支并提交，再用 task_land 落地。5) 对因此变为就绪的每个任务（task_get → unblocksOnDone）用 task_start_session 启动会话。6) 用 task_update 收尾：status done、review \"passed\"、started: [已启动的任务键]（没有则 []）。",

        // zh-TW
        (Locale::ZhTw, PromptKey::Header) => "[任務] {key} {title}",
        (Locale::ZhTw, PromptKey::Claimed) => "{key} 已為本工作階段認領，不要再呼叫 task_claim。",
        (Locale::ZhTw, PromptKey::Worktree) => "你在自己的 git worktree 中工作，分支 {branch}，基於 {base} 建立。在這個分支上提交；不要切換分支，也不要改動主檢出。",
        (Locale::ZhTw, PromptKey::Tools) => "任務工具：task_get（詳情）、task_update（狀態、完成）、task_land、task_start_session、task_list、task_create、task_release。",
        (Locale::ZhTw, PromptKey::Finish) => "流程：1) 完成工作——步驟是你自己的計畫，不要建成新任務。2) 把 {key} 設為 in_review。3) 執行 Reviewer 子代理審查你的改動，修正發現的問題直到審查通過。4) 把基礎分支合併進你的分支並提交，再用 task_land 落地。5) 對因此變為就緒的每個任務（task_get → unblocksOnDone）用 task_start_session 啟動工作階段。6) 用 task_update 收尾：status done、review \"passed\"、started: [已啟動的任務鍵]（沒有則 []）。",

        (_, PromptKey::Header) => "[Task] {key} {title}",
        (_, PromptKey::Claimed) => "{key} is already claimed for this session — do not call task_claim.",
        (_, PromptKey::Worktree) => "You work in your own git worktree on branch {branch}, created from {base}. Commit on this branch; do not switch branches or touch the main checkout.",
        (_, PromptKey::Tools) => "Task tools: task_get (details), task_update (status, finishing), task_land, task_start_session, task_list, task_create, task_release.",
        (_, PromptKey::Finish) => "Workflow: 1) Do the work — steps are your own plan, not new tasks. 2) Set {key} to in_review. 3) Run a Reviewer subagent on your changes and fix what it finds until it comes back clean. 4) Merge the base branch into your branch, commit, then land it with task_land. 5) Start a session with task_start_session for every task that becomes ready (task_get → unblocksOnDone). 6) Finish with task_update: status done, review \"passed\" and started: [the keys you started] ([] when none).",
    }
}

/// Render `key` for `lang`, replacing every `{name}` with its argument.
pub fn render(lang: &str, key: PromptKey, args: &[(&str, &str)]) -> String {
    let mut out = t(lang, key).to_string();
    for (name, value) in args {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

/// The whole opening prompt. `worktree` is `(branch, base)`; a session
/// assigned without a worktree gets no worktree sentence.
pub fn opening_prompt(
    lang: &str,
    key: &str,
    title: &str,
    worktree: Option<(&str, &str)>,
) -> String {
    let args = [("key", key), ("title", title)];
    let mut parts = vec![
        render(lang, PromptKey::Header, &args),
        render(lang, PromptKey::Claimed, &args),
    ];
    if let Some((branch, base)) = worktree {
        parts.push(render(
            lang,
            PromptKey::Worktree,
            &[("branch", branch), ("base", base)],
        ));
    }
    parts.push(render(lang, PromptKey::Tools, &args));
    parts.push(render(lang, PromptKey::Finish, &args));
    parts.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_KEYS: [PromptKey; 5] = [
        PromptKey::Header,
        PromptKey::Claimed,
        PromptKey::Worktree,
        PromptKey::Tools,
        PromptKey::Finish,
    ];

    /// Words the agent acts on; translating one would break the protocol.
    const PROTOCOL_WORDS: [(PromptKey, &[&str]); 3] = [
        (PromptKey::Claimed, &["task_claim"]),
        (
            PromptKey::Tools,
            &["task_get", "task_update", "task_land", "task_start_session"],
        ),
        (
            PromptKey::Finish,
            &[
                "in_review",
                "task_land",
                "task_start_session",
                "unblocksOnDone",
                "task_update",
                "done",
                "\"passed\"",
                "started",
            ],
        ),
    ];

    fn placeholders(template: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut rest = template;
        while let Some(start) = rest.find('{') {
            let after = &rest[start + 1..];
            let Some(end) = after.find('}') else { break };
            out.push(after[..end].to_string());
            rest = &after[end + 1..];
        }
        out.sort();
        out
    }

    #[test]
    fn every_product_locale_answers_every_key() {
        for locale in crate::tray_i18n::ALL {
            for key in ALL_KEYS {
                assert!(
                    !t(locale.as_tag(), key).trim().is_empty(),
                    "{} {key:?} is empty",
                    locale.as_tag()
                );
            }
        }
    }

    #[test]
    fn every_locale_keeps_the_english_placeholders() {
        for locale in crate::tray_i18n::ALL {
            for key in ALL_KEYS {
                assert_eq!(
                    placeholders(t(locale.as_tag(), key)),
                    placeholders(t("en", key)),
                    "{} {key:?} changed the placeholders",
                    locale.as_tag()
                );
            }
        }
    }

    #[test]
    fn every_locale_keeps_the_protocol_words() {
        for locale in crate::tray_i18n::ALL {
            for (key, words) in PROTOCOL_WORDS {
                let copy = t(locale.as_tag(), key);
                for word in words {
                    assert!(
                        copy.contains(word),
                        "{} {key:?} lost {word}",
                        locale.as_tag()
                    );
                }
            }
        }
    }

    #[test]
    fn locales_are_translated() {
        for locale in crate::tray_i18n::ALL {
            if locale == Locale::En {
                continue;
            }
            assert_ne!(
                t(locale.as_tag(), PromptKey::Finish),
                t("en", PromptKey::Finish),
                "{} Finish is untranslated",
                locale.as_tag()
            );
        }
        assert_eq!(t("de", PromptKey::Header), "[Aufgabe] {key} {title}");
        assert_eq!(t("zh-TW", PromptKey::Header), "[任務] {key} {title}");
    }

    #[test]
    fn opening_prompt_names_the_task_branch_and_finishing_rules() {
        let prompt = opening_prompt("en", "T-12", "Add login", Some(("t-12-add-login", "main")));
        assert!(prompt.starts_with("[Task] T-12 Add login\n\n"), "{prompt}");
        assert!(prompt.contains("T-12 is already claimed for this session"));
        assert!(prompt.contains("branch t-12-add-login, created from main"));
        assert!(prompt.contains("Set T-12 to in_review"));
        assert!(prompt.contains(
            "Merge the base branch into your branch, commit, then land it with task_land"
        ));
        assert!(!prompt.contains('{'), "unfilled placeholder: {prompt}");
    }

    #[test]
    fn opening_prompt_without_worktree_drops_the_worktree_sentence() {
        let prompt = opening_prompt("en", "T-3", "Docs", None);
        assert!(!prompt.contains("worktree"), "{prompt}");
        assert!(prompt.contains("T-3 is already claimed"));
        let zh = opening_prompt("zh", "T-3", "文档", Some(("t-3", "main")));
        assert!(zh.starts_with("[任务] T-3 文档"), "{zh}");
        assert!(zh.contains("分支 t-3，基于 main 创建"), "{zh}");
    }

    #[test]
    fn unknown_locale_falls_back_to_english() {
        let _home = crate::test_support::TestAppHome::new("task-prompt-i18n");
        assert_eq!(t("he", PromptKey::Header), "[Task] {key} {title}");
        assert_eq!(t("zh_CN", PromptKey::Header), "[任务] {key} {title}");
    }
}
