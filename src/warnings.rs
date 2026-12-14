use chrono::{DateTime, Duration, Utc};
use slatedb::manifest::VersionedManifest;

use crate::dto::{ObjectEntry, Severity, WarningDto};

/// The writer's actual l0_max_ssts isn't recorded. Warn at SlateDB's default.
const L0_WARN_COUNT: usize = 8;
const STALE_MANIFEST_AFTER_MINS: i64 = 10;
const WAL_WINDOW_WARN: u64 = 100;
/// Compactions create short-lived checkpoints. Allow three default
/// 10-minute GC intervals for the collector to sweep expired ones.
const EXPIRED_CHECKPOINT_GRACE_MINS: i64 = 30;

pub fn compute_warnings(
    m: &VersionedManifest,
    entries: &[ObjectEntry<u64>],
    now: DateTime<Utc>,
) -> Vec<WarningDto> {
    // Inspect only the counts and checkpoint metadata needed by the rules.
    let trees = std::iter::once((None, m.l0().len())).chain(
        m.segments()
            .iter()
            .map(|s| (Some(s.prefix().as_ref()), s.l0().len())),
    );
    evaluate(
        m.checkpoints()
            .iter()
            .map(|c| (c.manifest_id, c.expire_time)),
        trees,
        m.next_wal_sst_id(),
        m.replay_after_wal_id(),
        entries,
        now,
    )
}

fn evaluate<'a>(
    checkpoints: impl IntoIterator<Item = (u64, Option<DateTime<Utc>>)>,
    trees: impl IntoIterator<Item = (Option<&'a [u8]>, usize)>,
    next_wal_sst_id: u64,
    replay_after_wal_id: u64,
    entries: &[ObjectEntry<u64>],
    now: DateTime<Utc>,
) -> Vec<WarningDto> {
    let mut out = Vec::new();
    let mut stale = 0;
    let mut oldest = None;
    let mut missing = 0;
    let mut first_missing = None;
    for (id, expiry) in checkpoints {
        if let Some(t) =
            expiry.filter(|t| now - *t > Duration::minutes(EXPIRED_CHECKPOINT_GRACE_MINS))
        {
            stale += 1;
            oldest = Some(oldest.unwrap_or(t).min(t));
        }
        if entries.binary_search_by_key(&id, |e| e.id).is_err() {
            missing += 1;
            first_missing.get_or_insert(id);
        }
    }
    if let Some(oldest) = oldest {
        out.push(WarningDto {
            code: "expired_checkpoint",
            severity: Severity::Warn,
            message: format!(
                "{stale} checkpoint{} expired over {EXPIRED_CHECKPOINT_GRACE_MINS} minutes ago \
                 and never swept (oldest {}m) — is the garbage collector running?",
                if stale > 1 { "s" } else { "" },
                (now - oldest).num_minutes()
            ),
        });
    }
    if let Some(id) = first_missing {
        out.push(WarningDto {
            code: "checkpoint_manifest_gced",
            severity: Severity::Error,
            message: format!(
                "{missing} checkpoint{} reference manifest versions that no longer exist (e.g. #{id})",
                if missing > 1 { "s" } else { "" },
            ),
        });
    }

    // l0_max_ssts applies to each segment and the root independently.
    for (segment, count) in trees {
        if count >= L0_WARN_COUNT {
            let location = match segment {
                Some(prefix) => format!("segment 0x{}", hex::encode(prefix)),
                None => "L0".to_string(),
            };
            out.push(WarningDto {
                code: "l0_backlog",
                severity: Severity::Warn,
                message: format!(
                    "{count} L0 SSTs in {location} (slatedb's default flush cap is {L0_WARN_COUNT}) — is the compactor keeping up?"
                ),
            });
        }
    }

    if entries
        .last()
        .is_some_and(|e| now - e.last_modified > Duration::minutes(STALE_MANIFEST_AFTER_MINS))
    {
        out.push(WarningDto {
            code: "stale_manifest",
            severity: Severity::Info,
            message: format!(
                "no manifest update in over {STALE_MANIFEST_AFTER_MINS} minutes — the DB may simply be idle"
            ),
        });
    }

    let wal_window = next_wal_sst_id
        .saturating_sub(1)
        .saturating_sub(replay_after_wal_id);
    if wal_window > WAL_WINDOW_WARN {
        out.push(WarningDto {
            code: "wal_window_large",
            severity: Severity::Warn,
            message: format!(
                "{wal_window} un-replayed WAL SSTs — restart replay will be slow and L0 flushes may be falling behind"
            ),
        });
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<Utc> {
        DateTime::from_timestamp(1_000_000, 0).unwrap()
    }

    fn manifest(age_mins: i64) -> ObjectEntry<u64> {
        ObjectEntry {
            id: 10,
            size_bytes: 1,
            last_modified: now() - Duration::minutes(age_mins),
        }
    }

    #[test]
    fn healthy_manifest_has_no_warnings() {
        assert!(evaluate([], [(None, 2)], 6, 5, &[manifest(0)], now()).is_empty());
    }

    #[test]
    fn recently_expired_checkpoints_are_normal_gc_lag() {
        let checkpoints = [
            (10, Some(now() - Duration::minutes(30))),
            (10, Some(now() + Duration::minutes(1))),
            (10, None),
        ];
        assert!(evaluate(checkpoints, [], 6, 5, &[manifest(0)], now()).is_empty());
    }

    #[test]
    fn long_stale_expired_checkpoint_warns() {
        let checkpoints = [31, 45, 1].map(|age| (10, Some(now() - Duration::minutes(age))));
        let warnings = evaluate(checkpoints, [], 6, 5, &[manifest(0)], now());
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].code, "expired_checkpoint");
        assert!(warnings[0].message.contains("2 checkpoints"));
        assert!(warnings[0].message.contains("oldest 45m"));
    }

    #[test]
    fn checkpoint_referencing_gced_manifest_errors() {
        let warnings = evaluate([(3, None)], [], 6, 5, &[manifest(0)], now());
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].code, "checkpoint_manifest_gced");
        assert_eq!(warnings[0].severity, Severity::Error);
    }

    #[test]
    fn l0_backlog_warns_per_tree() {
        let trees = [(None, 8), (Some(&[0xaa][..]), 9), (Some(&[0xbb][..]), 1)];
        let warnings = evaluate([], trees, 6, 5, &[manifest(0)], now());
        assert_eq!(warnings.len(), 2);
        assert!(warnings.iter().all(|w| w.code == "l0_backlog"));
        assert!(warnings[1].message.contains("segment 0xaa"));
    }

    #[test]
    fn stale_manifest_is_informational() {
        let warnings = evaluate([], [], 6, 5, &[manifest(11)], now());
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].code, "stale_manifest");
        assert_eq!(warnings[0].severity, Severity::Info);
    }

    #[test]
    fn large_wal_window_warns() {
        let warnings = evaluate([], [], 202, 100, &[], now());
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].code, "wal_window_large");
    }

    #[test]
    fn wal_window_never_underflows() {
        assert!(evaluate([], [], 0, 100, &[], now()).is_empty());
    }
}
