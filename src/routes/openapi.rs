//! OpenAPI document for the REST API, served at `/api/openapi.json` with a
//! reference UI at `/api/docs`.

use axum::response::Html;
use axum::Json;
use utoipa::OpenApi;

#[derive(OpenApi)]
#[openapi(
    info(
        title = "Outcrop API",
        description = "Read-only REST API for inspecting SlateDB databases directly from \
                       object storage. Databases are auto-discovered and addressed by id \
                       `{store}:{path}`, URL-encoded as a single path segment. The dashboard \
                       performs zero writes.",
        license(name = "Apache-2.0"),
    ),
    paths(
        super::dbs::health,
        super::dbs::list,
        super::metrics::metrics,
        super::overview::overview,
        super::activity::list,
        super::lsm::lsm_summary,
        super::lsm::level_slice,
        super::wal::wal,
        super::manifests::ids,
        super::manifests::list,
        super::manifests::get_one,
        super::manifests::diff,
        super::ssts::get_one,
        super::compactions::state,
        super::compactions::list,
        super::compactions::get_one,
        super::compactions::input,
        super::checkpoints::list,
        super::checkpoints::clones,
        super::garbage::garbage,
        super::garbage::gc_events,
        super::search::search,
    ),
    tags(
        (name = "fleet", description = "Discovery, health and Prometheus metrics"),
        (name = "overview", description = "Per-DB headline stats and warnings"),
        (name = "activity", description = "Manifest transition feed"),
        (name = "lsm", description = "LSM tree structure"),
        (name = "wal", description = "Write-ahead log"),
        (name = "manifests", description = "Manifest versions and diffs"),
        (name = "ssts", description = "SST detail"),
        (name = "compactions", description = "Compactor state and history"),
        (name = "checkpoints", description = "Checkpoints and clones"),
        (name = "garbage", description = "Space amplification and GC observations"),
        (name = "search", description = "Cross-resource search"),
    )
)]
struct ApiDoc;

pub fn document() -> utoipa::openapi::OpenApi {
    ApiDoc::openapi()
}

pub async fn spec() -> Json<utoipa::openapi::OpenApi> {
    Json(document())
}

/// Interactive API reference: a static page that renders the spec with
/// Scalar. The viewer script comes from a CDN, so the page (unlike the
/// spec itself) needs internet access — same trade-off as the SPA's fonts.
pub async fn docs() -> Html<&'static str> {
    Html(
        r#"<!doctype html>
<html>
  <head>
    <title>Outcrop API</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  </head>
  <body>
    <script id="api-reference" data-url="/api/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>"#,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec_documents_every_route_and_serializes() {
        let doc = document();
        let json = serde_json::to_value(&doc).unwrap();
        let paths = json["paths"].as_object().unwrap();
        for p in [
            "/api/health",
            "/api/dbs",
            "/metrics",
            "/api/dbs/{db}/overview",
            "/api/dbs/{db}/activity",
            "/api/dbs/{db}/lsm/summary",
            "/api/dbs/{db}/lsm/level",
            "/api/dbs/{db}/wal",
            "/api/dbs/{db}/manifests",
            "/api/dbs/{db}/manifests/ids",
            "/api/dbs/{db}/manifests/diff",
            "/api/dbs/{db}/manifests/{id}",
            "/api/dbs/{db}/ssts/{ulid}",
            "/api/dbs/{db}/compactor/state",
            "/api/dbs/{db}/compactions",
            "/api/dbs/{db}/compactions/{ulid}",
            "/api/dbs/{db}/compactions/{ulid}/input",
            "/api/dbs/{db}/checkpoints",
            "/api/dbs/{db}/clones",
            "/api/dbs/{db}/garbage",
            "/api/dbs/{db}/garbage/events",
            "/api/dbs/{db}/search",
        ] {
            assert!(paths.contains_key(p), "spec missing path {p}");
        }
        let mut operations = std::collections::HashSet::new();
        for path in paths.values() {
            let id = path["get"]["operationId"].as_str().unwrap();
            assert!(operations.insert(id), "duplicate OpenAPI operation id {id}");
        }
        assert!(!paths.contains_key("/api/dbs/{db}/lsm"));
        // Schemas referenced from responses must have been collected.
        let schemas = json["components"]["schemas"].as_object().unwrap();
        for s in [
            "OverviewDto",
            "LsmSummaryDto",
            "ManifestDto",
            "ErrorDto",
            "KeyDto",
            "CompactionWorkerDto",
            "CompactionInputDto",
            "CompactionPublicationDto",
            "SubcompactionDto",
            "WalSstDto",
        ] {
            assert!(schemas.contains_key(s), "spec missing schema {s}");
        }
        assert!(!schemas.contains_key("ObjectEntry_u64"));
        for name in ["SstViewDto", "OutputSstDto"] {
            let fields = &schemas[name]["properties"];
            assert_eq!(fields["ulid"]["type"], "string");
            assert!(fields.get("sst_id").is_none());
        }
        let job = &schemas["CompactionDto"];
        let fields = job["properties"].as_object().unwrap();
        let required = job["required"].as_array().unwrap();
        assert!(fields.contains_key("worker"));
        assert!(!required.iter().any(|v| v == "worker"));
        assert!(fields.contains_key("publication"));
        assert!(!required.iter().any(|v| v == "publication"));
        assert!(required.iter().any(|v| v == "subcompactions"));
        assert_eq!(fields["subcompactions"]["type"], "array");
        let list_params = paths["/api/dbs/{db}/compactions"]["get"]["parameters"]
            .as_array()
            .unwrap();
        assert!(list_params.iter().any(|p| p["name"] == "progress"));
    }
}
