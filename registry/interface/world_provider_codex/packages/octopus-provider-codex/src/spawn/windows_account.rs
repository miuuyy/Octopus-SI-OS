use std::io::{Error, ErrorKind, Result};
use std::sync::Arc;

use octopus_appserver_proto::{
    ChatgptAuthTokensRefreshResponse, ClientRequest, JSONRPCError, JSONRPCErrorError,
    JSONRPCMessage, JSONRPCResponse, LoginAccountParams, LoginAccountResponse, RequestId,
};
use octopus_login::{AuthManager, CodexAuth};

use super::{Duration, SpawnAppServerClient, timeout};

pub(super) struct Account {
    manager: Arc<AuthManager>,
    revision: u64,
    current: CodexAuth,
    account_id: String,
}

impl Account {
    pub(super) async fn open(manager: Arc<AuthManager>) -> Result<Self> {
        manager.reload().await;
        let revision = manager.owner_revision();
        let current = manager.auth().await.ok_or_else(|| {
            Error::new(
                ErrorKind::PermissionDenied,
                "Sign in to ChatGPT in this Windows Home",
            )
        })?;
        let account_id = current
            .get_account_id()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                Error::new(
                    ErrorKind::PermissionDenied,
                    "This Home requires a ChatGPT account",
                )
            })?;
        let account = Self {
            manager,
            revision,
            current,
            account_id,
        };
        account.verify()?;
        Ok(account)
    }

    fn verify(&self) -> Result<()> {
        if self.manager.owner_revision() != self.revision
            || self.manager.auth_store_failure().is_some()
            || self
                .manager
                .refresh_failure_for_auth(&self.current)
                .is_some()
            || self.current.get_account_id().as_ref() != Some(&self.account_id)
        {
            return Err(Error::new(
                ErrorKind::PermissionDenied,
                "The Home account changed or requires sign-in",
            ));
        }
        Ok(())
    }

    pub(super) fn login(&self) -> Result<ClientRequest> {
        Ok(ClientRequest::LoginAccount {
            request_id: RequestId::String("octopus-account".to_string()),
            params: LoginAccountParams::ChatgptAuthTokens {
                access_token: self.current.get_token()?,
                chatgpt_account_id: self.account_id.clone(),
                chatgpt_plan_type: None,
            },
        })
    }

    async fn refresh(
        &mut self,
        previous: Option<&str>,
    ) -> Result<ChatgptAuthTokensRefreshResponse> {
        self.verify()?;
        if previous.is_some_and(|id| id != self.account_id) {
            return Err(Error::new(
                ErrorKind::PermissionDenied,
                "ChatGPT account mismatch",
            ));
        }
        self.current = self.manager.renew_chatgpt_account(&self.current).await?;
        self.verify()?;
        Ok(ChatgptAuthTokensRefreshResponse {
            access_token: self.current.get_token()?,
            chatgpt_account_id: self.account_id.clone(),
            chatgpt_plan_type: None,
        })
    }

    pub(super) async fn response(
        &mut self,
        id: RequestId,
        previous: Option<&str>,
    ) -> JSONRPCMessage {
        let message = match timeout(Duration::from_secs(9), self.refresh(previous)).await {
            Ok(Ok(refreshed)) => match serde_json::to_value(refreshed) {
                Ok(result) => return JSONRPCMessage::Response(JSONRPCResponse { id, result }),
                Err(_) => "Could not encode ChatGPT account refresh",
            },
            Ok(Err(_)) => "Could not refresh this Home's ChatGPT account. Sign in again.",
            Err(_) => "ChatGPT account refresh timed out",
        };
        JSONRPCMessage::Error(JSONRPCError {
            id,
            error: JSONRPCErrorError {
                code: -32001,
                message: message.to_string(),
                data: None,
            },
        })
    }
}

pub(super) async fn login(client: &SpawnAppServerClient, request: ClientRequest) -> Result<()> {
    let result = timeout(
        super::INITIALIZE_TIMEOUT,
        client.request_typed::<LoginAccountResponse>(request),
    )
    .await
    .map_err(|_| {
        Error::new(
            ErrorKind::TimedOut,
            "ChatGPT account initialization timed out",
        )
    })?;
    match result {
        Ok(LoginAccountResponse::ChatgptAuthTokens {}) => Ok(()),
        _ => Err(Error::new(
            ErrorKind::PermissionDenied,
            "The managed Codex CLI did not accept this Home's ChatGPT account",
        )),
    }
}
