use octopus_descriptors::InterfaceId;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
pub use octopus_app_server_interface::application_consent_contract::{
    BrowserConsentOperation, BrowserConsentPolicyDecision, BrowserOriginConsentPolicy,
    ConsentPersistence,
};
pub(crate) use octopus_app_server_interface::projection::{OperatorPermissionDecision as Decision, OperatorPermissionPersistence as Persistence, OperatorPermissionOffer as Offer, OperatorPermissionResponse as Response, OperatorPermissionChoice as Choice};
fn string_error(error: impl std::fmt::Display) -> String { error.to_string() }
fn require(ok: bool, error: &str) -> Result<(),String> { if ok {Ok(())} else {Err(error.into())} }
fn permission_persistence(value: ConsentPersistence) -> Persistence {
    match value { ConsentPersistence::Once => Persistence::Once, ConsentPersistence::Session => Persistence::Session, ConsentPersistence::Always => Persistence::Always }
}

pub(crate) trait BrowserOriginConsentPolicyExt {
    fn require_download(&self, receipt: &Value) -> Result<(), String>;
    fn offer(&self, client: &InterfaceId, origin: &str) -> Result<Offer, String>;
}

impl BrowserOriginConsentPolicyExt for BrowserOriginConsentPolicy {
    fn require_download(&self, receipt: &Value) -> Result<(), String> {
        let chain = receipt["url_chain"].as_array().ok_or("Browser download receipt has no URL chain")?;
        for url in chain.iter().chain(std::iter::once(&receipt["url"])) {
            let url = url.as_str().ok_or("Browser download receipt has a malformed URL")?;
            let origin = reqwest::Url::parse(url).map_err(string_error)?.origin().ascii_serialization();
            if !origin.starts_with("http://") && !origin.starts_with("https://") { continue; }
            let (decision, _) = self.resolve(&origin, BrowserConsentOperation::Download)?;
            require(decision == BrowserConsentPolicyDecision::Allowed, &format!("Current browser origin policy denies downloads from {origin}"))?;
        }
        Ok(())
    }

    fn offer(&self, client: &InterfaceId, origin: &str) -> Result<Offer, String> {
        let (decision, persistent) = self.resolve(origin, BrowserConsentOperation::Upload)?;
        require(decision == BrowserConsentPolicyDecision::Allowed,"Current browser origin policy denies this upload")?;
        require(!self.permitted_persistence.is_empty() && self.permitted_persistence.len()<=3
            && self.permitted_persistence.iter().enumerate().all(|(i,p)| !self.permitted_persistence[..i].contains(p)),"Browser upload persistence configuration is invalid")?;
        offer(client,self.permitted_persistence.iter().copied().map(permission_persistence).filter(|p| *p!=Persistence::Always || persistent).collect())
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct HistoryPolicy { pub allow_history_access:bool, pub allow_global_persistent_approval:bool }
impl HistoryPolicy {
    pub(crate) fn offer(&self, client:&InterfaceId) -> Result<Offer,String> {
        require(self.allow_history_access,"Current browser policy denies history access")?;
        let mut choices=vec![Persistence::Once]; if self.allow_global_persistent_approval {choices.push(Persistence::Always);}
        offer(client,choices)
    }
}
fn offer(client:&InterfaceId, persistence:Vec<Persistence>) -> Result<Offer,String> {
    require(!persistence.is_empty(),"Browser permission has no eligible approval choice")?;
    let mut choices=persistence.into_iter().map(|persistence| Choice{decision:Decision::Accept,persistence}).collect::<Vec<_>>();
    choices.push(Choice{decision:Decision::Decline,persistence:Persistence::Once});
    let offer=Offer{client_interface:client.clone(),offered_choices:choices};offer.validate()?;Ok(offer)
}
pub(crate) fn params(request_id:&str,call_id:&str,offer:Option<&Offer>) -> Value {
    let mut value=json!({"request_id":request_id,"call_id":call_id});
    if let Some(offer)=offer {value["offered_choices"]=json!(offer.offered_choices);}
    value
}
pub(crate) fn validate_offer(offer:Option<&Offer>,expected:Option<&Offer>) -> Result<(),String> {
    require(offer==expected,"Browser permission offer changed its current policy or exact client")?;
    if let Some(offer)=offer {offer.validate()?;} Ok(())
}

#[cfg(test)]
mod download_policy_tests {
    use super::*;

    #[test]
    fn downloads_are_refused_when_any_network_origin_of_the_receipt_is_denied() {
        let policy: BrowserOriginConsentPolicy = serde_json::from_value(json!({"permitted_persistence":["once"],
            "requirements":{"default_policy":{},"origins":[]},
            "configuration":{"default_policy":{},"origins":[{"pattern":"https://*.blocked.example","policy":{"downloads":"deny"}}]}})).unwrap();
        let receipt = |chain: Value, url: &str| json!({"url_chain":chain,"url":url});
        assert!(policy.require_download(&receipt(json!(["https://open.example/a"]), "https://open.example/a")).is_ok());
        assert!(policy.require_download(&receipt(json!(["data:text/plain,hi"]), "data:text/plain,hi")).is_ok());
        for (chain, url) in [(json!(["https://open.example/r", "https://cdn.blocked.example/f"]), "https://cdn.blocked.example/f"),
            (json!([]), "blob:https://cdn.blocked.example/0d1c")] {
            assert!(policy.require_download(&receipt(chain, url)).unwrap_err().contains("denies downloads from https://cdn.blocked.example"));
        }
        assert!(policy.require_download(&json!({"url":"https://open.example/a"})).is_err());
    }
}
