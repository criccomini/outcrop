use chrono::{DateTime, Utc};
use serde::Serialize;

/// JSON response for an API error.
#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct ErrorDto {
    pub error: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct KeyDto {
    pub hex: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub utf8: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct BoundDto {
    pub key: KeyDto,
    pub inclusive: bool,
}

/// A key range; a missing bound means unbounded on that side.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct RangeDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub start: Option<BoundDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub end: Option<BoundDto>,
}

/// A logical view. Its size is the full physical SST estimate, even when
/// the view exposes only a portion of the keys.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct SstViewDto {
    pub view_id: String,
    pub ulid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub first_key: Option<KeyDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub last_key: Option<KeyDto>,
    pub est_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub compression: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub visible_range: Option<RangeDto>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct SortedRunDto {
    pub id: u32,
    /// Estimated bytes of distinct physical files referenced by this run.
    pub est_bytes: u64,
    pub ssts: Vec<SstViewDto>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct TreeDto {
    pub l0: Vec<SstViewDto>,
    pub runs: Vec<SortedRunDto>,
    pub l0_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct SegmentDto {
    pub prefix: KeyDto,
    pub tree: TreeDto,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct CheckpointDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub name: Option<String>,
    pub manifest_id: u64,
    pub create_time: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub expire_time: Option<DateTime<Utc>>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct CheckpointStatusDto {
    #[serde(flatten)]
    pub checkpoint: CheckpointDto,
    /// Whether the referenced manifest still exists in the object store.
    pub manifest_available: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct ExternalDbDto {
    pub path: String,
    pub source_checkpoint_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub final_checkpoint_id: Option<String>,
    pub sst_count: usize,
    /// A clone with no final checkpoint on its parent no longer depends on it.
    pub detached: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct ManifestDto {
    pub id: u64,
    pub initialized: bool,
    pub writer_epoch: u64,
    pub compactor_epoch: u64,
    pub next_wal_sst_id: u64,
    pub replay_after_wal_id: u64,
    pub last_l0_seq: u64,
    pub last_l0_clock_tick: i64,
    pub recent_snapshot_min_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub last_compacted_l0_sst_view_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub wal_object_store_uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub segment_extractor_name: Option<String>,
    pub tree: TreeDto,
    pub segments: Vec<SegmentDto>,
    pub checkpoints: Vec<CheckpointDto>,
    pub external_dbs: Vec<ExternalDbDto>,
}

/// Lightweight manifest listing entry: built from the object-store LIST
/// alone, without fetching any manifest contents.
#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct ManifestIdDto {
    pub id: u64,
    pub last_modified: DateTime<Utc>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct ManifestSummaryDto {
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub last_modified: Option<DateTime<Utc>>,
    pub writer_epoch: u64,
    pub compactor_epoch: u64,
    pub l0_count: usize,
    pub sorted_run_count: usize,
    /// Number of SST views, including multiple views of a shared file.
    pub sst_count: usize,
    /// Estimated LSM size, counting each referenced SST file once.
    pub est_total_bytes: u64,
    /// Stored size of the manifest object itself, in bytes.
    pub manifest_size_bytes: u64,
    pub checkpoint_count: usize,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Info,
    Warn,
    Error,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct WarningDto {
    #[schema(value_type = String)]
    pub code: &'static str,
    pub severity: Severity,
    pub message: String,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct ManifestTotals {
    pub l0_count: usize,
    pub sorted_run_count: usize,
    /// Number of SST views, including multiple views of a shared file.
    pub sst_count: usize,
    pub l0_bytes: u64,
    pub est_total_bytes: u64,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct OverviewDto {
    pub db_path: String,
    pub provider: String,
    pub manifest_id: u64,
    pub initialized: bool,
    pub writer_epoch: u64,
    pub compactor_epoch: u64,
    #[serde(flatten)]
    pub totals: ManifestTotals,
    pub segment_count: usize,
    pub next_wal_sst_id: u64,
    pub replay_after_wal_id: u64,
    pub last_l0_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub last_l0_approx_time: Option<DateTime<Utc>>,
    pub recent_snapshot_min_seq: u64,
    pub checkpoint_count: usize,
    pub clone_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub wal_object_store_uri: Option<String>,
    pub manifest_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub oldest_manifest_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub latest_manifest_written_at: Option<DateTime<Utc>>,
    pub warnings: Vec<WarningDto>,
}

/// Per-level aggregate for the summary LSM view. `ssts` is present only
/// when the level is small enough to render SSTs individually.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct LevelSummaryDto {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub run_id: Option<u32>,
    pub is_l0: bool,
    pub sst_count: usize,
    pub est_bytes: u64,
    /// SSTs-per-bucket depth across the key space (read amplification).
    pub coverage: Vec<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub ssts: Option<Vec<SstViewDto>>,
}

/// Segment descriptor without tree contents: enough for tabs and totals.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct SegmentMetaDto {
    pub prefix: KeyDto,
    pub sst_count: usize,
    pub est_bytes: u64,
}

/// Summary-first LSM payload: O(levels × buckets) regardless of how many
/// SSTs the tree holds, so huge DBs render without shipping every SST.
#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct LsmSummaryDto {
    pub manifest_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub segment_extractor_name: Option<String>,
    pub segments: Vec<SegmentMetaDto>,
    /// Segment whose levels are below; absent = the root tree.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub segment: Option<usize>,
    pub root_sst_count: usize,
    /// Bucket count of every `coverage` array in `levels`.
    pub buckets: usize,
    /// Bucket edge keys (bucket i spans bucket_keys[i]..bucket_keys[i+1]);
    /// empty when the tree has no keyed SSTs.
    pub bucket_keys: Vec<KeyDto>,
    pub levels: Vec<LevelSummaryDto>,
    pub total_bytes: u64,
    pub l0_bytes: u64,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SstInfoDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub first_key: Option<KeyDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub last_key: Option<KeyDto>,
    pub index_offset: u64,
    pub index_len: u64,
    pub filter_offset: u64,
    pub filter_len: u64,
    pub stats_offset: u64,
    pub stats_len: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub compression: Option<String>,
    pub sst_type: String,
    pub filter_format: String,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SstStatsDto {
    pub num_puts: u64,
    pub num_deletes: u64,
    pub num_merges: u64,
    pub num_rows: u64,
    pub raw_key_bytes: u64,
    pub raw_val_bytes: u64,
    pub block_count: usize,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct BlockMetaDto {
    pub offset: u64,
    pub first_key: KeyDto,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct BlockIndexDto {
    pub blocks: Vec<BlockMetaDto>,
    pub total_blocks: usize,
    pub truncated: bool,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SstDetailDto {
    pub ulid: String,
    pub location: String,
    pub size_bytes: u64,
    pub last_modified: DateTime<Utc>,
    pub info: SstInfoDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub stats: Option<SstStatsDto>,
    pub index: BlockIndexDto,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SourceDto {
    pub kind: String,
    pub id: String,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct CompactionInputDto {
    /// Retained manifest used to resolve the job's original sources.
    pub manifest_id: u64,
    /// Estimated on-disk bytes of the distinct input SST files.
    pub est_bytes: u64,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct OutputSstDto {
    pub ulid: String,
    pub est_bytes: u64,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct CompactionWorkerDto {
    pub worker_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub last_heartbeat: Option<DateTime<Utc>>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SubcompactionDto {
    /// Zero-based position within the job.
    pub index: usize,
    pub output_ssts: Vec<OutputSstDto>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct CompactionPublicationDto {
    /// Manifest inspected alongside the running job.
    pub manifest_id: u64,
    /// Distinct worker outputs referenced by the destination run. A view
    /// may expose only part of a file's key range.
    pub sst_ulids: Vec<String>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct CompactionDto {
    pub id: String,
    pub status: String,
    pub is_drain: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub segment: Option<KeyDto>,
    pub sources: Vec<SourceDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub destination: Option<u32>,
    pub bytes_processed: u64,
    pub output_ssts: Vec<OutputSstDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub worker: Option<CompactionWorkerDto>,
    /// Worker progress may be available before the job's final outputs.
    pub subcompactions: Vec<SubcompactionDto>,
    /// Live observation only. Omitted when the destination couldn't be checked.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub publication: Option<CompactionPublicationDto>,
    pub active: bool,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct VersionedCompactionsDto {
    pub id: u64,
    /// Write time of this .compactions snapshot when available from the listing.
    /// An observation of job state, not an exact worker timestamp.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub last_modified: Option<DateTime<Utc>>,
    pub compactor_epoch: u64,
    pub compactions: Vec<CompactionDto>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct CompactorStateDto {
    pub manifest_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub compactions: Option<VersionedCompactionsDto>,
}

/// On-demand SST listing for one level (L0 or a sorted run) restricted to
/// a key range — the drill-down for levels too large for per-SST detail
/// in the summary payload.
#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct LevelSliceDto {
    /// SSTs in the level overlapping the requested range.
    pub total: usize,
    pub truncated: bool,
    pub ssts: Vec<SstViewDto>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SortedRunSummaryDto {
    pub id: u32,
    pub est_bytes: u64,
    pub sst_count: usize,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct RunChangeDto {
    pub id: u32,
    pub ssts_added: Vec<SstViewDto>,
    pub ssts_removed: Vec<SstViewDto>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct CheckpointChangeDto {
    pub id: String,
    /// (value in a, value in b)
    #[schema(value_type = Vec<u64>, max_items = 2, min_items = 2)]
    pub manifest_id: (u64, u64),
    /// (value in a, value in b); null = no expiry.
    #[schema(value_type = Vec<Option<String>>, max_items = 2, min_items = 2)]
    pub expire_time: (Option<DateTime<Utc>>, Option<DateTime<Utc>>),
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct ScalarChangeDto {
    pub field: String,
    pub a: String,
    pub b: String,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct ManifestDiffDto {
    pub a: u64,
    pub b: u64,
    pub l0_added: Vec<SstViewDto>,
    pub l0_removed: Vec<SstViewDto>,
    pub runs_added: Vec<SortedRunSummaryDto>,
    pub runs_removed: Vec<SortedRunSummaryDto>,
    pub runs_changed: Vec<RunChangeDto>,
    pub segments_added: Vec<KeyDto>,
    pub segments_removed: Vec<KeyDto>,
    pub checkpoints_added: Vec<CheckpointDto>,
    pub checkpoints_removed: Vec<CheckpointDto>,
    pub checkpoints_changed: Vec<CheckpointChangeDto>,
    pub external_dbs_added: Vec<ExternalDbDto>,
    pub external_dbs_removed: Vec<ExternalDbDto>,
    pub scalars: Vec<ScalarChangeDto>,
}

/// Internal object-store listing entry shared by WAL, manifest, compactions,
/// and compacted-SST caches.
#[derive(Clone, Debug)]
pub struct ObjectEntry<Id> {
    pub id: Id,
    pub size_bytes: u64,
    pub last_modified: DateTime<Utc>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct WalSstDto {
    pub id: u64,
    pub size_bytes: u64,
    pub last_modified: DateTime<Utc>,
}

impl From<&ObjectEntry<u64>> for WalSstDto {
    fn from(entry: &ObjectEntry<u64>) -> Self {
        Self {
            id: entry.id,
            size_bytes: entry.size_bytes,
            last_modified: entry.last_modified,
        }
    }
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct WalWriteStatsDto {
    /// Trailing interval ending at the time the WAL was listed.
    pub seconds: u32,
    pub count: usize,
    pub bytes: u64,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct WalDto {
    pub manifest_id: u64,
    pub next_wal_sst_id: u64,
    pub replay_after_wal_id: u64,
    /// All listed files above the replay boundary, including newer writes
    /// beyond the manifest's last known WAL ID.
    pub replay_count: usize,
    pub replay_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub oldest_replay_at: Option<DateTime<Utc>>,
    pub observed_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub last_write_at: Option<DateTime<Utc>>,
    /// Retained WAL files written in each interval, across the full listing.
    pub write_stats: Vec<WalWriteStatsDto>,
    /// Across all WAL SSTs, not just the returned page.
    pub total_bytes: u64,
    pub total_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub wal_object_store_uri: Option<String>,
    /// Number of files newer than the first entry of this page.
    pub offset: usize,
    /// Inclusive end ID to request for the preceding page.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub newer_id: Option<u64>,
    /// Newest first, ending at the requested ID and bounded by the limit.
    pub entries: Vec<WalSstDto>,
    /// Optional bounded overview for listings larger than the file limit.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub history: Option<Vec<WalSstDto>>,
}

/// Aggregate view of one SST-list change: enough for a feed line.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct SstDeltaDto {
    pub count: usize,
    pub bytes: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, utoipa::ToSchema)]
pub struct RunChangeSummaryDto {
    pub id: u32,
    pub added: SstDeltaDto,
    pub removed: SstDeltaDto,
}

/// Aggregate manifest diff for the activity feed: the same classification
/// signal as [`ManifestDiffDto`] without the per-SST lists, so payloads
/// stay bounded however churny the transition. The full diff is one click
/// away on the manifest-diff page.
#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct DiffSummaryDto {
    pub l0_added: SstDeltaDto,
    pub l0_removed: SstDeltaDto,
    pub runs_added: Vec<SortedRunSummaryDto>,
    pub runs_removed: Vec<SortedRunSummaryDto>,
    pub runs_changed: Vec<RunChangeSummaryDto>,
    pub segments_added: usize,
    pub segments_removed: usize,
    pub checkpoints_added: Vec<CheckpointDto>,
    pub checkpoints_removed: Vec<CheckpointDto>,
    pub checkpoints_changed: usize,
    pub external_dbs_added: usize,
    pub external_dbs_removed: usize,
    pub scalars: Vec<ScalarChangeDto>,
}

/// One manifest transition (a → b) in the activity feed.
#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct ActivityDto {
    pub a: u64,
    pub b: u64,
    /// When manifest `b` was written.
    pub at: DateTime<Utc>,
    pub diff: DiffSummaryDto,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct HealthDto {
    #[schema(value_type = String)]
    pub status: &'static str,
    pub store_count: usize,
    /// Discovered DBs as of the last scan; absent before the first scan.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub db_count: Option<usize>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct DbInfoDto {
    /// "{store}:{path}" — encode as a single segment in /api/dbs/{db}.
    pub id: String,
    pub store: String,
    pub path: String,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct DbsDto {
    pub scanned_at: DateTime<Utc>,
    pub dbs: Vec<DbInfoDto>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum GcKind {
    Compacted,
    Wal,
    Manifest,
}

/// One object observed to have disappeared from a listing between two
/// refreshes — almost always a GC deletion.
#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct GcEventDto {
    pub kind: GcKind,
    /// ULID for compacted SSTs, numeric id for WAL SSTs and manifests.
    pub id: String,
    pub size_bytes: u64,
    pub written_at: DateTime<Utc>,
    /// Last listing refresh that still saw the object.
    pub last_seen_at: DateTime<Utc>,
    /// First listing refresh that no longer saw it.
    pub missing_at: DateTime<Utc>,
    /// Whether a fresh manifest read after the listing still referenced
    /// the missing object. True indicates an anomaly. Omitted if the
    /// latest manifest could not be read.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub referenced: Option<bool>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct GcEventsDto {
    /// Observation starts when this server first listed the DB; sweeps
    /// before that (or while no dashboard is running) are not recorded.
    pub observing_since: DateTime<Utc>,
    /// Newest first, capped.
    pub events: Vec<GcEventDto>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SearchSstObjectDto {
    pub location: String,
    pub size_bytes: u64,
    pub last_modified: DateTime<Utc>,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SearchManifestHitDto {
    pub id: u64,
    /// Where in the tree the ULID matched, e.g. "SST in SR 3" or
    /// "L0 view id".
    pub places: Vec<String>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SearchRole {
    Job,
    Output,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SearchCompactionHitDto {
    /// Newest .compactions version containing this hit.
    pub version: u64,
    pub job_id: String,
    pub role: SearchRole,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SearchCheckpointHitDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub name: Option<String>,
    pub manifest_id: u64,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SearchSstHitDto {
    pub ulid: String,
    /// Present when the fragment matched a distinct view ID.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub view_id: Option<String>,
    pub level: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub segment: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub prefix: Option<KeyDto>,
    pub est_bytes: u64,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct SearchDto {
    pub query: String,
    /// ID fragments search just this manifest. Full IDs use the history scan.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub manifest_id: Option<u64>,
    /// Up to 20 matching SSTs, preferring suffixes shown on chart bars.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sst_matches: Vec<SearchSstHitDto>,
    /// The compacted SST object itself, when it exists in the store.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub sst_object: Option<SearchSstObjectDto>,
    /// Manifests referencing the ULID, newest first (capped).
    pub manifests: Vec<SearchManifestHitDto>,
    pub manifests_scanned: usize,
    pub manifests_total: usize,
    pub compactions: Vec<SearchCompactionHitDto>,
    pub checkpoints: Vec<SearchCheckpointHitDto>,
}

/// Per-directory breakdown of stored objects: live (referenced by the latest
/// manifest), pinned (kept alive only by an unexpired checkpoint), and
/// reclaimable (what the GC would eventually delete).
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq, utoipa::ToSchema)]
pub struct GarbageCategoryDto {
    pub stored_count: usize,
    pub stored_bytes: u64,
    pub live_count: usize,
    pub live_bytes: u64,
    pub pinned_count: usize,
    pub pinned_bytes: u64,
    pub reclaimable_count: usize,
    pub reclaimable_bytes: u64,
}

/// One unexpired checkpoint and how much storage it keeps alive beyond
/// what the latest manifest already references.
#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct GarbagePinnerDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub name: Option<String>,
    pub manifest_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub expire_time: Option<DateTime<Utc>>,
    pub manifest_available: bool,
    /// Data bytes (compacted + WAL) referenced only via this checkpoint.
    pub extra_bytes: u64,
    pub extra_count: usize,
}

#[derive(Serialize, Clone, Debug, utoipa::ToSchema)]
pub struct GarbageDto {
    pub manifest_id: u64,
    pub live_checkpoint_count: usize,
    pub expired_checkpoint_count: usize,
    /// Unexpired checkpoints whose manifest no longer exists.
    pub dangling_checkpoint_count: usize,
    /// Unexpired checkpoints, heaviest pinner first.
    pub pinners: Vec<GarbagePinnerDto>,
    pub compacted: GarbageCategoryDto,
    pub wal: GarbageCategoryDto,
    pub manifests: GarbageCategoryDto,
    pub stored_bytes: u64,
    pub live_bytes: u64,
    pub pinned_bytes: u64,
    pub reclaimable_bytes: u64,
    /// stored / live over data objects (compacted + WAL); absent when
    /// nothing is live.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub space_amp: Option<f64>,
    /// When the oldest reclaimable object was written.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub oldest_reclaimable_at: Option<DateTime<Utc>>,
}
