use super::*;

impl CodexAppServerInterfaceDriver {
    pub(crate) async fn drain_turn(
        &self,
        context: TurnContext<'_, '_>,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<TurnDrainOutcome, InterfaceDriverError> {
        let native_tools = native_tool_names(context);
        let lifecycle_held = context.lifecycle.is_some();
        self.drain_turn_with(context, thread_id, turn_id, &native_tools, &|event| {
            parallel_drain_admits(lifecycle_held, &native_tools, event)
                && !matches!(
                    event,
                    AppServerEvent::ServerRequest(ServerRequest::DynamicToolCall { params, .. })
                        if params.thread_id != thread_id || params.turn_id != turn_id
                )
        })
        .await
    }

    pub(crate) async fn drain_turn_with(
        &self,
        context: TurnContext<'_, '_>,
        thread_id: &str,
        turn_id: &str,
        native_tools: &BTreeSet<String>,
        admits: &(dyn Fn(&AppServerEvent) -> bool + Sync),
    ) -> Result<TurnDrainOutcome, InterfaceDriverError> {
        let sink = context.sink;
        sink.bind_live_stream(thread_id, turn_id)?;
        let control = context.control;
        let mut drain = TurnDrain::default();
        let provider_account_events_enabled = self.provider_operations()?.is_some();
        let mut client = self.client.lock().await;
        loop {
            if self.has_pending_request(context.scope).await {
                let event = if context.turn_interrupted.load(std::sync::atomic::Ordering::Acquire) {
                    None
                } else {
                    take_next_parallel_event(&mut client, admits)
                };
                let step = match event {
                    Some(AppServerEvent::ServerNotification(notification)) => {
                        self.drain_notification(context, thread_id, turn_id, provider_account_events_enabled, &mut drain, notification).await?
                    }
                    Some(AppServerEvent::ServerRequest(request)) => {
                        self.drain_server_request(context, thread_id, turn_id, &mut drain, &mut client, request).await?
                    }
                    None => {
                        flush_pending_delta(sink, &mut drain.pending_delta, &mut drain.delta_seq)?;
                        let _effect_guard = context.effect_gate.clone().lock_owned().await;
                        if context.turn_interrupted.load(std::sync::atomic::Ordering::Acquire) {
                            return Ok(TurnDrainOutcome::AwaitingResults);
                        }
                        let continuity = sink.continuity_snapshot();
                        let late_calls = LateCallWake::capture(context, thread_id, turn_id, native_tools, continuity.as_ref());
                        control.publish(CodexTurnControlTarget::Suspended {
                            handle: client.request_handle(),
                            request_ids: self.next_request_id.clone(),
                            pending_requests: self.pending_server_requests.clone(),
                            attachments: self.attachments.clone(),
                            scope: context.scope.clone(),
                            output: std::sync::Weak::new(),
                            continuity,
                            handoff_barrier: context.handoff_barrier.clone(),
                            effect_gate: context.effect_gate.clone(),
                            turn_interrupted: context.turn_interrupted.clone(),
                            thread_id: thread_id.to_string(),
                            turn_id: turn_id.to_string(),
                            late_calls,
                        });
                        return Ok(TurnDrainOutcome::AwaitingResults);
                    }
                    Some(other) => {
                        client.restore_ready_events(vec![other]);
                        return Ok(TurnDrainOutcome::AwaitingResults);
                    }
                };
                if let DrainStep::Done(outcome) = step {
                    return Ok(outcome);
                }
                continue;
            }
            let event = match drain.flush_deadline {
                Some(deadline) => tokio::select! {
                    event = client.next_event() => Some(event),
                    _ = tokio::time::sleep_until(deadline) => None,
                },
                None => Some(client.next_event().await),
            };
            let Some(event) = event else {
                flush_pending_delta(context.sink, &mut drain.pending_delta, &mut drain.delta_seq)?;
                drain.flush_deadline = None;
                continue;
            };
            let step = match event {
                Some(AppServerEvent::ServerNotification(notification)) => {
                    self.drain_notification(context, thread_id, turn_id, provider_account_events_enabled, &mut drain, notification).await?
                }
                Some(AppServerEvent::ServerRequest(request)) => {
                    self.drain_server_request(context, thread_id, turn_id, &mut drain, &mut client, request).await?
                }
                Some(AppServerEvent::UnknownServerNotification { notification, error }) => {
                    if let Some(params) = &notification.params
                        && (params.get("threadId").and_then(serde_json::Value::as_str)
                            .is_some_and(|candidate| candidate != thread_id)
                            || params.get("turnId").or_else(|| params.pointer("/turn/id"))
                                .and_then(serde_json::Value::as_str)
                                .is_some_and(|candidate| candidate != turn_id))
                    {
                        continue;
                    }
                    return Err(InterfaceDriverError::FailedClosed(format!(
                        "Codex app-server notification '{}' could not be admitted: {error}",
                        notification.method
                    )));
                }
                Some(AppServerEvent::Disconnected { message }) => {
                    if let Some(error) = drain.terminal_error.take() {
                        sink.clear_pending();
                        control.finish();
                        sink.send_terminal(error)?;
                        return Ok(TurnDrainOutcome::Complete);
                    }
                    return Err(InterfaceDriverError::Transport(format!(
                        "app-server disconnected mid-turn: {message}"
                    )));
                }
                Some(AppServerEvent::Lagged { skipped }) => {
                    return Err(InterfaceDriverError::FailedClosed(format!(
                        "app-server event stream lagged ({skipped} skipped); turn integrity lost"
                    )));
                }
                None => {
                    if let Some(error) = drain.terminal_error.take() {
                        sink.clear_pending();
                        control.finish();
                        sink.send_terminal(error)?;
                        return Ok(TurnDrainOutcome::Complete);
                    }
                    return Err(InterfaceDriverError::Transport(
                        "app-server event stream closed before TurnCompleted".into(),
                    ));
                }
            };
            if let DrainStep::Done(outcome) = step {
                return Ok(outcome);
            }
        }
    }
}

pub(crate) fn take_next_parallel_event(
    client: &mut AppServerClient,
    admits: &(dyn Fn(&AppServerEvent) -> bool + Sync),
) -> Option<AppServerEvent> {
    let ready = client.take_ready_events();
    let has_call = ready
        .iter()
        .take_while(|event| admits(event))
        .any(|event| {
            matches!(
                event,
                AppServerEvent::ServerRequest(ServerRequest::DynamicToolCall { .. })
            )
        });
    if !has_call {
        client.restore_ready_events(ready);
        return None;
    }
    let mut ready = ready.into_iter();
    let event = ready.next();
    client.restore_ready_events(ready.collect());
    event
}

pub(crate) fn native_tool_names(context: TurnContext<'_, '_>) -> BTreeSet<String> {
    let Some(native) = context.run_invocation else {
        return BTreeSet::new();
    };
    context
        .tool_names
        .iter()
        .filter(|(_, tool)| {
            native.affordances.affordances().iter().any(|row| row.name.as_str() == tool.as_str())
        })
        .map(|(name, _)| name.clone())
        .collect()
}

pub(crate) fn parallel_drain_admits(
    lifecycle_held: bool,
    native_tools: &BTreeSet<String>,
    event: &AppServerEvent,
) -> bool {
    match event {
        AppServerEvent::ServerNotification(ServerNotification::TurnCompleted(_)) => false,
        AppServerEvent::ServerNotification(ServerNotification::Error(error)) => {
            matches!(provider_error_output(error), ProviderErrorOutput::Retrying(_))
        }
        AppServerEvent::ServerNotification(ServerNotification::ItemCompleted(completed)) => completed.item.final_answer().is_none(),
        AppServerEvent::ServerNotification(_) => true,
        AppServerEvent::ServerRequest(ServerRequest::DynamicToolCall { params, .. }) => {
            !lifecycle_held && !native_tools.contains(&params.tool)
        }
        _ => false,
    }
}
