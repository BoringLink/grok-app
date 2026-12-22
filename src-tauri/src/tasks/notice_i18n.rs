//! Localized copy of the task notices the host pushes into a running task
//! session (BOR-245): a header, one line per relevant change, and a footer.
//!
//! The host writes these turns itself, so the copy cannot come from
//! `src/i18n/`. One table per `tray_i18n::Locale`, English as the authority;
//! every table keeps the English placeholders and protocol words (tool
//! names, statuses).

use crate::tray_i18n::Locale;

/// One line of a notice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NoticeKey {
    Header,
    Footer,
    TaskEdited,
    TaskCanceled,
    TaskDeleted,
    TaskSplit,
    TaskReleased,
    BlockersChanged,
    BlockerMoved,
    ContractChanged,
    LandOverlap,
    SpecChanged,
    ScopeGrowth,
    ScopeOverlap,
    More,
    FixOpened,
    LandQueueTurn,
    LandQueueWait,
    LandQueueNext,
    MailIntent,
    MailNotice,
    MailQuestion,
    MailReply,
    DryMergePair,
    DryMergeBase,
}

pub const ALL_KEYS: [NoticeKey; 25] = [
    NoticeKey::Header,
    NoticeKey::Footer,
    NoticeKey::TaskEdited,
    NoticeKey::TaskCanceled,
    NoticeKey::TaskDeleted,
    NoticeKey::TaskSplit,
    NoticeKey::TaskReleased,
    NoticeKey::BlockersChanged,
    NoticeKey::BlockerMoved,
    NoticeKey::ContractChanged,
    NoticeKey::LandOverlap,
    NoticeKey::SpecChanged,
    NoticeKey::ScopeGrowth,
    NoticeKey::ScopeOverlap,
    NoticeKey::More,
    NoticeKey::FixOpened,
    NoticeKey::LandQueueTurn,
    NoticeKey::LandQueueWait,
    NoticeKey::LandQueueNext,
    NoticeKey::MailIntent,
    NoticeKey::MailNotice,
    NoticeKey::MailQuestion,
    NoticeKey::MailReply,
    NoticeKey::DryMergePair,
    NoticeKey::DryMergeBase,
];

impl NoticeKey {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Header => "header",
            Self::Footer => "footer",
            Self::TaskEdited => "task_edited",
            Self::TaskCanceled => "task_canceled",
            Self::TaskDeleted => "task_deleted",
            Self::TaskSplit => "task_split",
            Self::TaskReleased => "task_released",
            Self::BlockersChanged => "blockers_changed",
            Self::BlockerMoved => "blocker_moved",
            Self::ContractChanged => "contract_changed",
            Self::LandOverlap => "land_overlap",
            Self::SpecChanged => "spec_changed",
            Self::ScopeGrowth => "scope_growth",
            Self::ScopeOverlap => "scope_overlap",
            Self::More => "more",
            Self::FixOpened => "fix_opened",
            Self::LandQueueTurn => "land_queue_turn",
            Self::LandQueueWait => "land_queue_wait",
            Self::LandQueueNext => "land_queue_next",
            Self::MailIntent => "mail_intent",
            Self::MailNotice => "mail_notice",
            Self::MailQuestion => "mail_question",
            Self::MailReply => "mail_reply",
            Self::DryMergePair => "dry_merge_pair",
            Self::DryMergeBase => "dry_merge_base",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        ALL_KEYS.into_iter().find(|k| k.as_str() == raw)
    }
}

type Table = [&'static str; 25];

const EN: Table = [
    "[Task update] {key}",
    "Re-check your plan before you continue. task_get {key} shows the current task; task_changes lists every change after your cursor.",
    "{key} was edited ({fields}).",
    "{key} was canceled. Stop working on it and do not land.",
    "{key} was deleted. Stop working on it and do not land.",
    "{key} was split into subtasks. Read them with task_get before you continue.",
    "Your claim on {key} was released by someone else.",
    "The blockers of {key} changed.",
    "Blocker {blocker} changed status or landed.",
    "The contract on the edge from {blocker} changed: {contract}",
    "{task} landed and touched files in your scope: {files}. Merge the base branch before you land.",
    "The project spec changed to revision {revision} ({sections}). Acknowledge it with task_ack_spec before you land or finish.",
    "You are changing files outside the area you declared: {files}. Widen it with task_scope or stay inside it.",
    "{task} started changing files in your scope: {files}.",
    "…and {count} more. Use task_changes to read them.",
    "{fix} was opened to fix {blocker}, which your task depends on: {title}. Check whether your work relies on the defect; task_get {fix} shows it.",
    "{landed} landed; {base} is now at {commit}. It is your turn to land {key}: merge {base} into your branch, commit, then call task_land again. task_handoff_read {landed} shows what it delivered.",
    "{landed} landed; {base} is now at {commit}. {key} is number {position} in the land queue: merge {base} into your branch and keep working until it is your turn.",
    "It is your turn to land {key}: merge the base branch if it moved, then call task_land again.",
    "{from} intends to: {text} (files: {files}). If that collides with your work, answer with task_send replyTo {id}.",
    "Note from {from}: {text}",
    "{from} asks: {text} Answer with task_send replyTo {id}.",
    "{from} replied: {text}",
    "Your branch and {task}'s branch would conflict in {files}. Agree on who changes what with task_send before either of you lands.",
    "{key}'s branch would conflict with {base} in {files}. Merge {base} into your branch and resolve it before you land.",
];

const DE: Table = [
    "[Aufgaben-Update] {key}",
    "Prüfe deinen Plan, bevor du weitermachst. task_get {key} zeigt die aktuelle Aufgabe; task_changes listet alle Änderungen nach deinem Cursor.",
    "{key} wurde bearbeitet ({fields}).",
    "{key} wurde abgebrochen. Arbeite nicht weiter daran und lande nicht.",
    "{key} wurde gelöscht. Arbeite nicht weiter daran und lande nicht.",
    "{key} wurde in Teilaufgaben aufgeteilt. Lies sie mit task_get, bevor du weitermachst.",
    "Dein Claim auf {key} wurde von jemand anderem freigegeben.",
    "Die Blocker von {key} haben sich geändert.",
    "Blocker {blocker} hat seinen Status geändert oder wurde gelandet.",
    "Der Vertrag an der Kante von {blocker} hat sich geändert: {contract}",
    "{task} wurde gelandet und hat Dateien in deinem Bereich geändert: {files}. Merge den Basis-Branch, bevor du landest.",
    "Die Projekt-Spezifikation ist jetzt Revision {revision} ({sections}). Bestätige sie mit task_ack_spec, bevor du landest oder abschließt.",
    "Du änderst Dateien außerhalb deines deklarierten Bereichs: {files}. Erweitere ihn mit task_scope oder bleib darin.",
    "{task} ändert jetzt Dateien in deinem Bereich: {files}.",
    "…und {count} weitere. Lies sie mit task_changes.",
    "{fix} wurde geöffnet, um {blocker} zu beheben, von dem deine Aufgabe abhängt: {title}. Prüfe, ob deine Arbeit auf dem Fehler aufbaut; task_get {fix} zeigt ihn.",
    "{landed} wurde gelandet; {base} steht jetzt auf {commit}. Du bist dran, {key} zu landen: Merge {base} in deinen Branch, committe und rufe task_land erneut auf. task_handoff_read {landed} zeigt, was geliefert wurde.",
    "{landed} wurde gelandet; {base} steht jetzt auf {commit}. {key} ist Nummer {position} in der Lande-Warteschlange: Merge {base} in deinen Branch und arbeite weiter, bis du dran bist.",
    "Du bist dran, {key} zu landen: Merge den Basis-Branch, falls er sich bewegt hat, und rufe task_land erneut auf.",
    "{from} plant: {text} (Dateien: {files}). Wenn das mit deiner Arbeit kollidiert, antworte mit task_send replyTo {id}.",
    "Hinweis von {from}: {text}",
    "{from} fragt: {text} Antworte mit task_send replyTo {id}.",
    "{from} antwortet: {text}",
    "Dein Branch und der Branch von {task} würden in {files} kollidieren. Stimmt mit task_send ab, wer was ändert, bevor einer von euch landet.",
    "Der Branch von {key} würde mit {base} in {files} kollidieren. Merge {base} in deinen Branch und löse den Konflikt, bevor du landest.",
];

const ES: Table = [
    "[Actualización de tarea] {key}",
    "Revisa tu plan antes de continuar. task_get {key} muestra la tarea actual; task_changes lista todos los cambios posteriores a tu cursor.",
    "{key} fue editada ({fields}).",
    "{key} fue cancelada. Deja de trabajar en ella y no la integres.",
    "{key} fue eliminada. Deja de trabajar en ella y no la integres.",
    "{key} se dividió en subtareas. Léelas con task_get antes de continuar.",
    "Otra persona liberó tu reclamo sobre {key}.",
    "Los bloqueadores de {key} cambiaron.",
    "El bloqueador {blocker} cambió de estado o se integró.",
    "El contrato del vínculo desde {blocker} cambió: {contract}",
    "{task} se integró y tocó archivos de tu ámbito: {files}. Fusiona la rama base antes de integrar.",
    "La especificación del proyecto pasó a la revisión {revision} ({sections}). Confírmala con task_ack_spec antes de integrar o terminar.",
    "Estás cambiando archivos fuera del área que declaraste: {files}. Amplíala con task_scope o quédate dentro.",
    "{task} empezó a cambiar archivos de tu ámbito: {files}.",
    "…y {count} más. Léelos con task_changes.",
    "Se abrió {fix} para corregir {blocker}, del que depende tu tarea: {title}. Comprueba si tu trabajo se apoya en el defecto; task_get {fix} lo muestra.",
    "{landed} se integró; {base} está ahora en {commit}. Te toca integrar {key}: fusiona {base} en tu rama, haz commit y vuelve a llamar a task_land. task_handoff_read {landed} muestra lo que entregó.",
    "{landed} se integró; {base} está ahora en {commit}. {key} es el número {position} en la cola de integración: fusiona {base} en tu rama y sigue trabajando hasta que sea tu turno.",
    "Te toca integrar {key}: fusiona la rama base si se movió y vuelve a llamar a task_land.",
    "{from} planea: {text} (archivos: {files}). Si choca con tu trabajo, responde con task_send replyTo {id}.",
    "Aviso de {from}: {text}",
    "{from} pregunta: {text} Responde con task_send replyTo {id}.",
    "{from} respondió: {text}",
    "Tu rama y la de {task} entrarían en conflicto en {files}. Acordad con task_send quién cambia qué antes de que alguno integre.",
    "La rama de {key} entraría en conflicto con {base} en {files}. Fusiona {base} en tu rama y resuélvelo antes de integrar.",
];

const FIL: Table = [
    "[Update sa gawain] {key}",
    "Suriin muli ang plano mo bago magpatuloy. Ipinapakita ng task_get {key} ang kasalukuyang gawain; inililista ng task_changes ang bawat pagbabago pagkatapos ng cursor mo.",
    "Na-edit ang {key} ({fields}).",
    "Kinansela ang {key}. Itigil ang trabaho rito at huwag i-land.",
    "Binura ang {key}. Itigil ang trabaho rito at huwag i-land.",
    "Hinati ang {key} sa mga subtask. Basahin ang mga ito gamit ang task_get bago magpatuloy.",
    "May ibang nag-release ng claim mo sa {key}.",
    "Nagbago ang mga blocker ng {key}.",
    "Nagbago ang status ng blocker na {blocker} o na-land ito.",
    "Nagbago ang kontrata sa ugnayan mula sa {blocker}: {contract}",
    "Na-land ang {task} at may binago itong mga file sa saklaw mo: {files}. I-merge ang base branch bago ka mag-land.",
    "Nasa rebisyon {revision} na ang spec ng proyekto ({sections}). Kilalanin ito gamit ang task_ack_spec bago mag-land o tumapos.",
    "Binabago mo ang mga file sa labas ng idineklara mong saklaw: {files}. Palawakin ito gamit ang task_scope o manatili sa loob.",
    "Nagsimulang baguhin ng {task} ang mga file sa saklaw mo: {files}.",
    "…at {count} pa. Basahin ang mga ito gamit ang task_changes.",
    "Binuksan ang {fix} para ayusin ang {blocker}, na inaasahan ng gawain mo: {title}. Tingnan kung umaasa ang trabaho mo sa depekto; ipinapakita ito ng task_get {fix}.",
    "Na-land ang {landed}; nasa {commit} na ang {base}. Ikaw na ang magla-land ng {key}: i-merge ang {base} sa branch mo, mag-commit, saka tawagin ulit ang task_land. Ipinapakita ng task_handoff_read {landed} ang inihatid nito.",
    "Na-land ang {landed}; nasa {commit} na ang {base}. Pang-{position} ang {key} sa land queue: i-merge ang {base} sa branch mo at magpatuloy hanggang ikaw na.",
    "Ikaw na ang magla-land ng {key}: i-merge ang base branch kung gumalaw ito, saka tawagin ulit ang task_land.",
    "Balak ng {from}: {text} (mga file: {files}). Kung bumabangga ito sa trabaho mo, sumagot gamit ang task_send replyTo {id}.",
    "Paalala mula sa {from}: {text}",
    "Tanong ng {from}: {text} Sumagot gamit ang task_send replyTo {id}.",
    "Sagot ng {from}: {text}",
    "Magkakasalungat ang branch mo at ang branch ng {task} sa {files}. Magkasundo gamit ang task_send kung sino ang magbabago ng ano bago mag-land ang alinman sa inyo.",
    "Sasalungat ang branch ng {key} sa {base} sa {files}. I-merge ang {base} sa branch mo at ayusin ito bago ka mag-land.",
];

const FR: Table = [
    "[Mise à jour de tâche] {key}",
    "Revois ton plan avant de continuer. task_get {key} affiche la tâche actuelle ; task_changes liste chaque changement après ton curseur.",
    "{key} a été modifiée ({fields}).",
    "{key} a été annulée. Arrête d’y travailler et ne l’intègre pas.",
    "{key} a été supprimée. Arrête d’y travailler et ne l’intègre pas.",
    "{key} a été découpée en sous-tâches. Lis-les avec task_get avant de continuer.",
    "Quelqu’un d’autre a libéré ta revendication sur {key}.",
    "Les bloqueurs de {key} ont changé.",
    "Le bloqueur {blocker} a changé de statut ou a été intégré.",
    "Le contrat sur le lien depuis {blocker} a changé : {contract}",
    "{task} a été intégrée et a touché des fichiers de ton périmètre : {files}. Fusionne la branche de base avant d’intégrer.",
    "La spécification du projet est passée à la révision {revision} ({sections}). Valide-la avec task_ack_spec avant d’intégrer ou de terminer.",
    "Tu modifies des fichiers hors de la zone déclarée : {files}. Élargis-la avec task_scope ou reste dedans.",
    "{task} a commencé à modifier des fichiers de ton périmètre : {files}.",
    "…et {count} de plus. Lis-les avec task_changes.",
    "{fix} a été ouverte pour corriger {blocker}, dont dépend ta tâche : {title}. Vérifie si ton travail repose sur le défaut ; task_get {fix} le montre.",
    "{landed} a été intégrée ; {base} est maintenant sur {commit}. C'est ton tour d'intégrer {key} : fusionne {base} dans ta branche, commite, puis rappelle task_land. task_handoff_read {landed} montre ce qu'elle a livré.",
    "{landed} a été intégrée ; {base} est maintenant sur {commit}. {key} est en position {position} dans la file d'intégration : fusionne {base} dans ta branche et continue jusqu'à ton tour.",
    "C'est ton tour d'intégrer {key} : fusionne la branche de base si elle a bougé, puis rappelle task_land.",
    "{from} prévoit : {text} (fichiers : {files}). Si cela entre en conflit avec ton travail, réponds avec task_send replyTo {id}.",
    "Note de {from} : {text}",
    "{from} demande : {text} Réponds avec task_send replyTo {id}.",
    "{from} a répondu : {text}",
    "Ta branche et celle de {task} entreraient en conflit dans {files}. Mettez-vous d'accord avec task_send sur qui change quoi avant que l'un de vous n'intègre.",
    "La branche de {key} entrerait en conflit avec {base} dans {files}. Fusionne {base} dans ta branche et résous-le avant d'intégrer.",
];

const ID: Table = [
    "[Pembaruan tugas] {key}",
    "Periksa ulang rencanamu sebelum melanjutkan. task_get {key} menampilkan tugas saat ini; task_changes mencantumkan setiap perubahan setelah kursormu.",
    "{key} diedit ({fields}).",
    "{key} dibatalkan. Hentikan pekerjaannya dan jangan di-land.",
    "{key} dihapus. Hentikan pekerjaannya dan jangan di-land.",
    "{key} dipecah menjadi subtugas. Baca dengan task_get sebelum melanjutkan.",
    "Klaimmu atas {key} dilepas oleh orang lain.",
    "Blocker {key} berubah.",
    "Blocker {blocker} berubah status atau sudah di-land.",
    "Kontrak pada tautan dari {blocker} berubah: {contract}",
    "{task} sudah di-land dan mengubah file dalam cakupanmu: {files}. Merge branch dasar sebelum kamu land.",
    "Spesifikasi proyek berubah ke revisi {revision} ({sections}). Akui dengan task_ack_spec sebelum land atau selesai.",
    "Kamu mengubah file di luar area yang kamu deklarasikan: {files}. Perluas dengan task_scope atau tetap di dalamnya.",
    "{task} mulai mengubah file dalam cakupanmu: {files}.",
    "…dan {count} lagi. Baca dengan task_changes.",
    "{fix} dibuka untuk memperbaiki {blocker}, yang menjadi dependensi tugasmu: {title}. Periksa apakah pekerjaanmu bergantung pada cacat itu; task_get {fix} menampilkannya.",
    "{landed} sudah di-land; {base} sekarang di {commit}. Giliranmu me-land {key}: merge {base} ke branch-mu, commit, lalu panggil task_land lagi. task_handoff_read {landed} menampilkan apa yang dikirimkannya.",
    "{landed} sudah di-land; {base} sekarang di {commit}. {key} berada di urutan {position} dalam antrean land: merge {base} ke branch-mu dan terus bekerja sampai giliranmu.",
    "Giliranmu me-land {key}: merge base branch jika bergerak, lalu panggil task_land lagi.",
    "{from} berencana: {text} (file: {files}). Jika bentrok dengan pekerjaanmu, balas dengan task_send replyTo {id}.",
    "Catatan dari {from}: {text}",
    "{from} bertanya: {text} Jawab dengan task_send replyTo {id}.",
    "{from} membalas: {text}",
    "Branch-mu dan branch {task} akan konflik di {files}. Sepakati dengan task_send siapa mengubah apa sebelum salah satu dari kalian me-land.",
    "Branch {key} akan konflik dengan {base} di {files}. Merge {base} ke branch-mu dan selesaikan sebelum me-land.",
];

const IT: Table = [
    "[Aggiornamento attività] {key}",
    "Ricontrolla il piano prima di continuare. task_get {key} mostra l’attività attuale; task_changes elenca ogni modifica dopo il tuo cursore.",
    "{key} è stata modificata ({fields}).",
    "{key} è stata annullata. Smetti di lavorarci e non integrarla.",
    "{key} è stata eliminata. Smetti di lavorarci e non integrarla.",
    "{key} è stata suddivisa in sotto-attività. Leggile con task_get prima di continuare.",
    "Qualcun altro ha rilasciato la tua presa in carico di {key}.",
    "I blocchi di {key} sono cambiati.",
    "Il blocco {blocker} ha cambiato stato o è stato integrato.",
    "Il contratto sul collegamento da {blocker} è cambiato: {contract}",
    "{task} è stata integrata e ha toccato file del tuo ambito: {files}. Unisci il branch base prima di integrare.",
    "La specifica del progetto è passata alla revisione {revision} ({sections}). Confermala con task_ack_spec prima di integrare o concludere.",
    "Stai modificando file fuori dall’area dichiarata: {files}. Allargala con task_scope o resta al suo interno.",
    "{task} ha iniziato a modificare file del tuo ambito: {files}.",
    "…e altre {count}. Leggile con task_changes.",
    "È stata aperta {fix} per correggere {blocker}, da cui dipende la tua attività: {title}. Verifica se il tuo lavoro si basa sul difetto; task_get {fix} lo mostra.",
    "{landed} è stata integrata; {base} ora è a {commit}. Tocca a te integrare {key}: fai il merge di {base} nel tuo branch, committa e richiama task_land. task_handoff_read {landed} mostra cosa ha consegnato.",
    "{landed} è stata integrata; {base} ora è a {commit}. {key} è al numero {position} nella coda di integrazione: fai il merge di {base} nel tuo branch e continua finché non tocca a te.",
    "Tocca a te integrare {key}: fai il merge del branch base se si è spostato, poi richiama task_land.",
    "{from} intende: {text} (file: {files}). Se va in conflitto con il tuo lavoro, rispondi con task_send replyTo {id}.",
    "Nota da {from}: {text}",
    "{from} chiede: {text} Rispondi con task_send replyTo {id}.",
    "{from} ha risposto: {text}",
    "Il tuo branch e quello di {task} andrebbero in conflitto in {files}. Accordatevi con task_send su chi cambia cosa prima che uno di voi integri.",
    "Il branch di {key} andrebbe in conflitto con {base} in {files}. Fai il merge di {base} nel tuo branch e risolvi prima di integrare.",
];

const JA: Table = [
    "[タスク更新] {key}",
    "続ける前に計画を見直してください。task_get {key} で現在のタスクを、task_changes でカーソル以降のすべての変更を確認できます。",
    "{key} が編集されました（{fields}）。",
    "{key} はキャンセルされました。作業をやめ、ランドしないでください。",
    "{key} は削除されました。作業をやめ、ランドしないでください。",
    "{key} はサブタスクに分割されました。続ける前に task_get で確認してください。",
    "{key} のクレームが他の人によって解放されました。",
    "{key} のブロッカーが変わりました。",
    "ブロッカー {blocker} のステータスが変わったか、ランドされました。",
    "{blocker} からの依存関係の契約が変わりました: {contract}",
    "{task} がランドされ、あなたの範囲のファイルを変更しました: {files}。ランドする前にベースブランチをマージしてください。",
    "プロジェクト仕様がリビジョン {revision} に変わりました（{sections}）。ランドや完了の前に task_ack_spec で確認してください。",
    "宣言した範囲の外のファイルを変更しています: {files}。task_scope で範囲を広げるか、範囲内にとどめてください。",
    "{task} があなたの範囲のファイルを変更し始めました: {files}。",
    "…ほか {count} 件。task_changes で確認してください。",
    "あなたのタスクが依存する {blocker} を修正するため {fix} が作成されました: {title}。作業がその欠陥に依存していないか確認してください。task_get {fix} で確認できます。",
    "{landed} がランドされ、{base} は {commit} になりました。{key} をランドする番です。{base} をブランチにマージしてコミットし、task_land を再度呼び出してください。task_handoff_read {landed} で引き渡し内容を確認できます。",
    "{landed} がランドされ、{base} は {commit} になりました。{key} はランド待ちの {position} 番目です。{base} をブランチにマージし、順番が来るまで作業を続けてください。",
    "{key} をランドする番です。ベースブランチが進んでいればマージしてから、task_land を再度呼び出してください。",
    "{from} の予定: {text}（ファイル: {files}）。作業と衝突する場合は task_send replyTo {id} で返信してください。",
    "{from} からのお知らせ: {text}",
    "{from} からの質問: {text} task_send replyTo {id} で回答してください。",
    "{from} からの返信: {text}",
    "あなたのブランチと {task} のブランチは {files} で衝突します。どちらかがランドする前に、task_send で誰が何を変更するか調整してください。",
    "{key} のブランチは {base} と {files} で衝突します。ランドする前に {base} をブランチにマージして解決してください。",
];

const KO: Table = [
    "[작업 업데이트] {key}",
    "계속하기 전에 계획을 다시 확인하세요. task_get {key}로 현재 작업을, task_changes로 커서 이후의 모든 변경을 볼 수 있습니다.",
    "{key}이(가) 수정되었습니다({fields}).",
    "{key}이(가) 취소되었습니다. 작업을 멈추고 랜딩하지 마세요.",
    "{key}이(가) 삭제되었습니다. 작업을 멈추고 랜딩하지 마세요.",
    "{key}이(가) 하위 작업으로 나뉘었습니다. 계속하기 전에 task_get으로 확인하세요.",
    "다른 사람이 {key}에 대한 클레임을 해제했습니다.",
    "{key}의 차단 작업이 바뀌었습니다.",
    "차단 작업 {blocker}의 상태가 바뀌었거나 랜딩되었습니다.",
    "{blocker}에서 오는 의존 관계의 계약이 바뀌었습니다: {contract}",
    "{task}이(가) 랜딩되면서 내 범위의 파일을 변경했습니다: {files}. 랜딩하기 전에 기준 브랜치를 병합하세요.",
    "프로젝트 사양이 리비전 {revision}(으)로 바뀌었습니다({sections}). 랜딩하거나 완료하기 전에 task_ack_spec으로 확인하세요.",
    "선언한 범위 밖의 파일을 변경하고 있습니다: {files}. task_scope로 범위를 넓히거나 범위 안에 머무르세요.",
    "{task}이(가) 내 범위의 파일을 변경하기 시작했습니다: {files}.",
    "…외 {count}건. task_changes로 확인하세요.",
    "작업이 의존하는 {blocker}를 고치기 위해 {fix}가 열렸습니다: {title}. 작업이 그 결함에 기대고 있는지 확인하세요. task_get {fix}로 볼 수 있습니다.",
    "{landed}이(가) 랜딩되어 {base}는 이제 {commit}입니다. {key}를 랜딩할 차례입니다. {base}를 브랜치에 병합하고 커밋한 뒤 task_land를 다시 호출하세요. task_handoff_read {landed}로 전달 내용을 볼 수 있습니다.",
    "{landed}이(가) 랜딩되어 {base}는 이제 {commit}입니다. {key}는 랜딩 대기열 {position}번입니다. {base}를 브랜치에 병합하고 차례가 올 때까지 작업을 계속하세요.",
    "{key}를 랜딩할 차례입니다. 기준 브랜치가 움직였다면 병합한 뒤 task_land를 다시 호출하세요.",
    "{from}의 계획: {text} (파일: {files}). 작업과 충돌하면 task_send replyTo {id}로 답하세요.",
    "{from}의 알림: {text}",
    "{from}의 질문: {text} task_send replyTo {id}로 답하세요.",
    "{from}의 답장: {text}",
    "내 브랜치와 {task}의 브랜치가 {files}에서 충돌합니다. 누구든 랜딩하기 전에 task_send로 누가 무엇을 바꿀지 조율하세요.",
    "{key}의 브랜치가 {base}와 {files}에서 충돌합니다. 랜딩 전에 {base}를 브랜치에 병합하고 해결하세요.",
];

const PT_BR: Table = [
    "[Atualização de tarefa] {key}",
    "Revise seu plano antes de continuar. task_get {key} mostra a tarefa atual; task_changes lista todas as mudanças depois do seu cursor.",
    "{key} foi editada ({fields}).",
    "{key} foi cancelada. Pare de trabalhar nela e não faça o land.",
    "{key} foi excluída. Pare de trabalhar nela e não faça o land.",
    "{key} foi dividida em subtarefas. Leia-as com task_get antes de continuar.",
    "Outra pessoa liberou sua reivindicação de {key}.",
    "Os bloqueadores de {key} mudaram.",
    "O bloqueador {blocker} mudou de status ou foi integrado.",
    "O contrato no vínculo vindo de {blocker} mudou: {contract}",
    "{task} foi integrada e alterou arquivos do seu escopo: {files}. Faça merge da branch base antes do land.",
    "A especificação do projeto passou para a revisão {revision} ({sections}). Confirme com task_ack_spec antes do land ou de concluir.",
    "Você está alterando arquivos fora da área declarada: {files}. Amplie-a com task_scope ou fique dentro dela.",
    "{task} começou a alterar arquivos do seu escopo: {files}.",
    "…e mais {count}. Leia-as com task_changes.",
    "{fix} foi aberta para corrigir {blocker}, do qual sua tarefa depende: {title}. Verifique se seu trabalho depende do defeito; task_get {fix} o mostra.",
    "{landed} foi integrada; {base} agora está em {commit}. É sua vez de integrar {key}: faça merge de {base} no seu branch, commit e chame task_land de novo. task_handoff_read {landed} mostra o que ela entregou.",
    "{landed} foi integrada; {base} agora está em {commit}. {key} é o número {position} na fila de integração: faça merge de {base} no seu branch e continue trabalhando até a sua vez.",
    "É sua vez de integrar {key}: faça merge do branch base se ele mudou e chame task_land de novo.",
    "{from} pretende: {text} (arquivos: {files}). Se isso conflitar com seu trabalho, responda com task_send replyTo {id}.",
    "Aviso de {from}: {text}",
    "{from} pergunta: {text} Responda com task_send replyTo {id}.",
    "{from} respondeu: {text}",
    "Seu branch e o de {task} entrariam em conflito em {files}. Combinem com task_send quem muda o quê antes que qualquer um integre.",
    "O branch de {key} entraria em conflito com {base} em {files}. Faça merge de {base} no seu branch e resolva antes de integrar.",
];

const RU: Table = [
    "[Обновление задачи] {key}",
    "Перепроверьте план, прежде чем продолжить. task_get {key} показывает текущую задачу; task_changes перечисляет все изменения после вашего курсора.",
    "{key} изменена ({fields}).",
    "{key} отменена. Прекратите работу над ней и не вливайте её.",
    "{key} удалена. Прекратите работу над ней и не вливайте её.",
    "{key} разбита на подзадачи. Прочитайте их через task_get, прежде чем продолжить.",
    "Кто-то другой снял вашу заявку на {key}.",
    "Блокеры {key} изменились.",
    "Блокер {blocker} сменил статус или был влит.",
    "Контракт на связи от {blocker} изменился: {contract}",
    "{task} влита и затронула файлы в вашей области: {files}. Слейте базовую ветку, прежде чем вливать свою.",
    "Спецификация проекта обновлена до ревизии {revision} ({sections}). Подтвердите её через task_ack_spec перед вливанием или завершением.",
    "Вы меняете файлы вне заявленной области: {files}. Расширьте её через task_scope или оставайтесь внутри.",
    "{task} начала менять файлы в вашей области: {files}.",
    "…и ещё {count}. Прочитайте их через task_changes.",
    "Открыта {fix} для исправления {blocker}, от которой зависит твоя задача: {title}. Проверь, не опирается ли твоя работа на дефект; task_get {fix} покажет его.",
    "{landed} влита; {base} теперь на {commit}. Твоя очередь влить {key}: слей {base} в свою ветку, закоммить и снова вызови task_land. task_handoff_read {landed} покажет, что она передала.",
    "{landed} влита; {base} теперь на {commit}. {key} — номер {position} в очереди на вливание: слей {base} в свою ветку и продолжай работать до своей очереди.",
    "Твоя очередь влить {key}: слей базовую ветку, если она сдвинулась, и снова вызови task_land.",
    "{from} собирается: {text} (файлы: {files}). Если это мешает твоей работе, ответь через task_send replyTo {id}.",
    "Сообщение от {from}: {text}",
    "{from} спрашивает: {text} Ответь через task_send replyTo {id}.",
    "{from} ответила: {text}",
    "Твоя ветка и ветка {task} конфликтуют в {files}. Договоритесь через task_send, кто что меняет, прежде чем кто-то из вас вольёт.",
    "Ветка {key} конфликтует с {base} в {files}. Слей {base} в свою ветку и разреши конфликт до вливания.",
];

const TA: Table = [
    "[பணி புதுப்பிப்பு] {key}",
    "தொடர்வதற்கு முன் உங்கள் திட்டத்தை மீண்டும் சரிபார்க்கவும். task_get {key} தற்போதைய பணியைக் காட்டும்; task_changes உங்கள் கர்சருக்குப் பிறகான ஒவ்வொரு மாற்றத்தையும் பட்டியலிடும்.",
    "{key} திருத்தப்பட்டது ({fields}).",
    "{key} ரத்து செய்யப்பட்டது. அதில் வேலையை நிறுத்தி, land செய்ய வேண்டாம்.",
    "{key} நீக்கப்பட்டது. அதில் வேலையை நிறுத்தி, land செய்ய வேண்டாம்.",
    "{key} துணைப் பணிகளாகப் பிரிக்கப்பட்டது. தொடர்வதற்கு முன் task_get மூலம் அவற்றைப் படிக்கவும்.",
    "{key} மீதான உங்கள் உரிமையை வேறொருவர் விடுவித்தார்.",
    "{key} இன் தடைகள் மாறின.",
    "தடை {blocker} நிலையை மாற்றியது அல்லது land செய்யப்பட்டது.",
    "{blocker} இலிருந்து வரும் இணைப்பின் ஒப்பந்தம் மாறியது: {contract}",
    "{task} land செய்யப்பட்டு உங்கள் வரம்பிலுள்ள கோப்புகளை மாற்றியது: {files}. land செய்வதற்கு முன் அடிப்படை branch ஐ merge செய்யவும்.",
    "திட்ட விவரக்குறிப்பு திருத்தம் {revision} க்கு மாறியது ({sections}). land அல்லது முடிப்பதற்கு முன் task_ack_spec மூலம் ஏற்கவும்.",
    "நீங்கள் அறிவித்த பகுதிக்கு வெளியே கோப்புகளை மாற்றுகிறீர்கள்: {files}. task_scope மூலம் விரிவாக்கவும் அல்லது அதற்குள் இருக்கவும்.",
    "{task} உங்கள் வரம்பிலுள்ள கோப்புகளை மாற்றத் தொடங்கியது: {files}.",
    "…மேலும் {count}. task_changes மூலம் படிக்கவும்.",
    "உங்கள் பணி சார்ந்திருக்கும் {blocker} ஐச் சரிசெய்ய {fix} திறக்கப்பட்டது: {title}. உங்கள் வேலை அந்தக் குறைபாட்டைச் சார்ந்திருக்கிறதா எனச் சரிபாருங்கள்; task_get {fix} அதைக் காட்டும்.",
    "{landed} land செய்யப்பட்டது; {base} இப்போது {commit} இல் உள்ளது. {key} ஐ land செய்ய உங்கள் முறை: {base} ஐ உங்கள் branch இல் merge செய்து commit செய்து, task_land ஐ மீண்டும் அழையுங்கள். task_handoff_read {landed} அது வழங்கியதைக் காட்டும்.",
    "{landed} land செய்யப்பட்டது; {base} இப்போது {commit} இல் உள்ளது. land வரிசையில் {key} எண் {position}: {base} ஐ உங்கள் branch இல் merge செய்து உங்கள் முறை வரும் வரை வேலையைத் தொடருங்கள்.",
    "{key} ஐ land செய்ய உங்கள் முறை: base branch நகர்ந்திருந்தால் merge செய்து, task_land ஐ மீண்டும் அழையுங்கள்.",
    "{from} திட்டம்: {text} (கோப்புகள்: {files}). உங்கள் வேலையுடன் மோதினால் task_send replyTo {id} மூலம் பதிலளியுங்கள்.",
    "{from} இடமிருந்து குறிப்பு: {text}",
    "{from} கேட்கிறது: {text} task_send replyTo {id} மூலம் பதிலளியுங்கள்.",
    "{from} பதிலளித்தது: {text}",
    "உங்கள் branch உம் {task} இன் branch உம் {files} இல் மோதும். உங்களில் யாராவது land செய்யும் முன், யார் எதை மாற்றுவது என்று task_send மூலம் ஒப்புக்கொள்ளுங்கள்.",
    "{key} இன் branch {base} உடன் {files} இல் மோதும். land செய்யும் முன் {base} ஐ உங்கள் branch இல் merge செய்து தீர்த்துக்கொள்ளுங்கள்.",
];

const TR: Table = [
    "[Görev güncellemesi] {key}",
    "Devam etmeden önce planını yeniden kontrol et. task_get {key} güncel görevi gösterir; task_changes imlecinden sonraki tüm değişiklikleri listeler.",
    "{key} düzenlendi ({fields}).",
    "{key} iptal edildi. Üzerinde çalışmayı bırak ve land etme.",
    "{key} silindi. Üzerinde çalışmayı bırak ve land etme.",
    "{key} alt görevlere bölündü. Devam etmeden önce task_get ile oku.",
    "{key} üzerindeki sahipliğin başka biri tarafından bırakıldı.",
    "{key} görevinin engelleyicileri değişti.",
    "Engelleyici {blocker} durum değiştirdi veya land edildi.",
    "{blocker} kaynaklı bağlantının sözleşmesi değişti: {contract}",
    "{task} land edildi ve kapsamındaki dosyalara dokundu: {files}. Land etmeden önce temel dalı birleştir.",
    "Proje belirtimi {revision} revizyonuna geçti ({sections}). Land etmeden veya bitirmeden önce task_ack_spec ile onayla.",
    "Bildirdiğin alanın dışındaki dosyaları değiştiriyorsun: {files}. task_scope ile genişlet veya alanın içinde kal.",
    "{task} kapsamındaki dosyaları değiştirmeye başladı: {files}.",
    "…ve {count} tane daha. task_changes ile oku.",
    "Görevinin bağlı olduğu {blocker} görevini düzeltmek için {fix} açıldı: {title}. Çalışmanın bu kusura dayanıp dayanmadığını kontrol et; task_get {fix} onu gösterir.",
    "{landed} indirildi; {base} artık {commit} konumunda. {key} görevini indirme sırası sende: {base} dalını kendi dalına birleştir, commit et ve task_land'i yeniden çağır. task_handoff_read {landed} neyi teslim ettiğini gösterir.",
    "{landed} indirildi; {base} artık {commit} konumunda. {key} indirme kuyruğunda {position}. sırada: {base} dalını kendi dalına birleştir ve sıran gelene kadar çalışmaya devam et.",
    "{key} görevini indirme sırası sende: temel dal ilerlediyse birleştir, sonra task_land'i yeniden çağır.",
    "{from} şunu yapmayı planlıyor: {text} (dosyalar: {files}). Çalışmanla çakışırsa task_send replyTo {id} ile yanıtla.",
    "{from} notu: {text}",
    "{from} soruyor: {text} task_send replyTo {id} ile yanıtla.",
    "{from} yanıtladı: {text}",
    "Dalın ile {task} dalı {files} içinde çakışacak. Biriniz indirmeden önce kimin neyi değiştireceğini task_send ile kararlaştırın.",
    "{key} dalı {base} ile {files} içinde çakışacak. İndirmeden önce {base} dalını kendi dalına birleştir ve çakışmayı çöz.",
];

const UK: Table = [
    "[Оновлення завдання] {key}",
    "Перевірте план, перш ніж продовжити. task_get {key} показує поточне завдання; task_changes перелічує всі зміни після вашого курсора.",
    "{key} змінено ({fields}).",
    "{key} скасовано. Припиніть роботу над ним і не вливайте його.",
    "{key} видалено. Припиніть роботу над ним і не вливайте його.",
    "{key} розбито на підзавдання. Прочитайте їх через task_get, перш ніж продовжити.",
    "Хтось інший зняв вашу заявку на {key}.",
    "Блокери {key} змінилися.",
    "Блокер {blocker} змінив статус або був влитий.",
    "Контракт на зв’язку від {blocker} змінився: {contract}",
    "{task} влито, і воно зачепило файли у вашій області: {files}. Злийте базову гілку, перш ніж вливати свою.",
    "Специфікацію проєкту оновлено до ревізії {revision} ({sections}). Підтвердіть її через task_ack_spec перед вливанням або завершенням.",
    "Ви змінюєте файли поза заявленою областю: {files}. Розширте її через task_scope або залишайтеся в її межах.",
    "{task} почало змінювати файли у вашій області: {files}.",
    "…і ще {count}. Прочитайте їх через task_changes.",
    "Відкрито {fix} для виправлення {blocker}, від якого залежить твоє завдання: {title}. Перевір, чи не спирається твоя робота на дефект; task_get {fix} покаже його.",
    "{landed} влито; {base} тепер на {commit}. Твоя черга влити {key}: злий {base} у свою гілку, закоміть і знову виклич task_land. task_handoff_read {landed} покаже, що воно передало.",
    "{landed} влито; {base} тепер на {commit}. {key} — номер {position} у черзі на вливання: злий {base} у свою гілку й працюй далі до своєї черги.",
    "Твоя черга влити {key}: злий базову гілку, якщо вона зрушила, і знову виклич task_land.",
    "{from} планує: {text} (файли: {files}). Якщо це заважає твоїй роботі, відповідай через task_send replyTo {id}.",
    "Повідомлення від {from}: {text}",
    "{from} питає: {text} Відповідай через task_send replyTo {id}.",
    "{from} відповіло: {text}",
    "Твоя гілка та гілка {task} конфліктують у {files}. Домовтеся через task_send, хто що змінює, перш ніж хтось із вас уллє.",
    "Гілка {key} конфліктує з {base} у {files}. Злий {base} у свою гілку та розв'яжи конфлікт до вливання.",
];

const ZH: Table = [
    "[任务更新] {key}",
    "继续之前请重新检查你的计划。task_get {key} 查看当前任务；task_changes 列出你的游标之后的所有变更。",
    "{key} 已被编辑（{fields}）。",
    "{key} 已被取消。停止相关工作，不要合入。",
    "{key} 已被删除。停止相关工作，不要合入。",
    "{key} 已拆分为子任务。继续之前请用 task_get 查看。",
    "你对 {key} 的认领已被他人释放。",
    "{key} 的前置任务发生了变化。",
    "前置任务 {blocker} 的状态已变化或已合入。",
    "来自 {blocker} 的依赖契约已变化：{contract}",
    "{task} 已合入，并改动了你范围内的文件：{files}。合入前请先合并基础分支。",
    "项目规格已更新到修订 {revision}（{sections}）。合入或完成前请用 task_ack_spec 确认。",
    "你正在修改声明范围之外的文件：{files}。请用 task_scope 扩大范围，或留在范围内。",
    "{task} 开始修改你范围内的文件：{files}。",
    "……另有 {count} 条。请用 task_changes 查看。",
    "已新建 {fix} 修复你的任务所依赖的 {blocker}：{title}。检查你的工作是否依赖该缺陷；task_get {fix} 可查看。",
    "{landed} 已落地；{base} 现在位于 {commit}。轮到你落地 {key}：把 {base} 合入你的分支并提交，然后再次调用 task_land。task_handoff_read {landed} 可查看它交付的内容。",
    "{landed} 已落地；{base} 现在位于 {commit}。{key} 在落地队列中排第 {position} 位：把 {base} 合入你的分支，继续工作直到轮到你。",
    "轮到你落地 {key}：如果基线分支有变化先合入，然后再次调用 task_land。",
    "{from} 计划：{text}（文件：{files}）。如与你的工作冲突，用 task_send replyTo {id} 回复。",
    "来自 {from} 的通知：{text}",
    "{from} 提问：{text} 用 task_send replyTo {id} 回答。",
    "{from} 回复：{text}",
    "你的分支与 {task} 的分支会在 {files} 冲突。在任一方落地前，用 task_send 商定谁改哪里。",
    "{key} 的分支会与 {base} 在 {files} 冲突。落地前先把 {base} 合入你的分支并解决冲突。",
];

const ZH_TW: Table = [
    "[任務更新] {key}",
    "繼續之前請重新檢查你的計畫。task_get {key} 查看目前任務；task_changes 列出你的游標之後的所有變更。",
    "{key} 已被編輯（{fields}）。",
    "{key} 已被取消。停止相關工作，不要合入。",
    "{key} 已被刪除。停止相關工作，不要合入。",
    "{key} 已拆分為子任務。繼續之前請用 task_get 查看。",
    "你對 {key} 的認領已被他人釋放。",
    "{key} 的前置任務發生了變化。",
    "前置任務 {blocker} 的狀態已變化或已合入。",
    "來自 {blocker} 的依賴契約已變化：{contract}",
    "{task} 已合入，並改動了你範圍內的檔案：{files}。合入前請先合併基礎分支。",
    "專案規格已更新到修訂 {revision}（{sections}）。合入或完成前請用 task_ack_spec 確認。",
    "你正在修改宣告範圍之外的檔案：{files}。請用 task_scope 擴大範圍，或留在範圍內。",
    "{task} 開始修改你範圍內的檔案：{files}。",
    "……另有 {count} 條。請用 task_changes 查看。",
    "已新建 {fix} 修復你的任務所依賴的 {blocker}：{title}。檢查你的工作是否依賴該缺陷；task_get {fix} 可查看。",
    "{landed} 已落地；{base} 現在位於 {commit}。輪到你落地 {key}：把 {base} 合入你的分支並提交，然後再次呼叫 task_land。task_handoff_read {landed} 可查看它交付的內容。",
    "{landed} 已落地；{base} 現在位於 {commit}。{key} 在落地佇列中排第 {position} 位：把 {base} 合入你的分支，繼續工作直到輪到你。",
    "輪到你落地 {key}：如果基線分支有變化先合入，然後再次呼叫 task_land。",
    "{from} 計畫：{text}（檔案：{files}）。如與你的工作衝突，用 task_send replyTo {id} 回覆。",
    "來自 {from} 的通知：{text}",
    "{from} 提問：{text} 用 task_send replyTo {id} 回答。",
    "{from} 回覆：{text}",
    "你的分支與 {task} 的分支會在 {files} 衝突。在任一方落地前，用 task_send 商定誰改哪裡。",
    "{key} 的分支會與 {base} 在 {files} 衝突。落地前先把 {base} 合入你的分支並解決衝突。",
];

fn table(locale: Locale) -> &'static Table {
    match locale {
        Locale::De => &DE,
        Locale::En => &EN,
        Locale::Es => &ES,
        Locale::Fil => &FIL,
        Locale::Fr => &FR,
        Locale::Id => &ID,
        Locale::It => &IT,
        Locale::Ja => &JA,
        Locale::Ko => &KO,
        Locale::PtBr => &PT_BR,
        Locale::Ru => &RU,
        Locale::Ta => &TA,
        Locale::Tr => &TR,
        Locale::Uk => &UK,
        Locale::Zh => &ZH,
        Locale::ZhTw => &ZH_TW,
    }
}

fn index(key: NoticeKey) -> usize {
    ALL_KEYS.iter().position(|k| *k == key).unwrap_or(0)
}

/// Template for `key` in `lang`; unknown locales get English.
pub fn t(lang: &str, key: NoticeKey) -> &'static str {
    table(Locale::parse(lang))[index(key)]
}

/// Render `key` for `lang`, replacing every `{name}` with its argument.
pub fn render(lang: &str, key: NoticeKey, args: &[(String, String)]) -> String {
    let mut out = t(lang, key).to_string();
    for (name, value) in args {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROTOCOL_WORDS: &[(NoticeKey, &[&str])] = &[
        (NoticeKey::Footer, &["task_get", "task_changes"]),
        (NoticeKey::TaskSplit, &["task_get"]),
        (NoticeKey::SpecChanged, &["task_ack_spec"]),
        (NoticeKey::ScopeGrowth, &["task_scope"]),
        (NoticeKey::More, &["task_changes"]),
    ];

    fn placeholders(template: &str) -> Vec<String> {
        let mut out = Vec::new();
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
    fn every_locale_answers_every_key_with_the_english_placeholders() {
        for locale in crate::tray_i18n::ALL {
            for key in ALL_KEYS {
                let copy = t(locale.as_tag(), key);
                assert!(!copy.trim().is_empty(), "{} {key:?}", locale.as_tag());
                assert_eq!(
                    placeholders(copy),
                    placeholders(t("en", key)),
                    "{} {key:?} changed the placeholders",
                    locale.as_tag()
                );
            }
        }
    }

    #[test]
    fn every_locale_keeps_the_protocol_words_and_is_translated() {
        for locale in crate::tray_i18n::ALL {
            for (key, words) in PROTOCOL_WORDS {
                for word in *words {
                    assert!(
                        t(locale.as_tag(), *key).contains(word),
                        "{} {key:?} lost {word}",
                        locale.as_tag()
                    );
                }
            }
            if locale != Locale::En {
                assert_ne!(t(locale.as_tag(), NoticeKey::Footer), EN[1]);
            }
        }
    }

    #[test]
    fn keys_round_trip_and_render_fills_placeholders() {
        for key in ALL_KEYS {
            assert_eq!(NoticeKey::parse(key.as_str()), Some(key));
        }
        let line = render(
            "en",
            NoticeKey::LandOverlap,
            &[
                ("task".into(), "T-3".into()),
                ("files".into(), "a.rs".into()),
            ],
        );
        assert_eq!(
            line,
            "T-3 landed and touched files in your scope: a.rs. Merge the base branch before you land."
        );
    }
}
