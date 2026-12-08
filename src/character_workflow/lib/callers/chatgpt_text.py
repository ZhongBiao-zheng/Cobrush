"""Streaming Responses calls using the user's local ChatGPT subscription."""

import asyncio

import httpx
from openai import APIConnectionError, AuthenticationError, OpenAI

from .. import chatgpt_auth
from .openai_text import OpenAITextError


class SubscriptionAuth(httpx.Auth):
    """Load the active login for each request, then retry one rejected credential."""

    requires_request_body = True

    def sync_auth_flow(self, request):
        credentials = chatgpt_auth.get_credentials()
        request.headers.update(chatgpt_auth.subscription_headers(credentials))
        response = yield request
        if response.status_code == 401:
            response.read()
            credentials = chatgpt_auth.get_credentials(
                rejected_access_token=credentials.access_token
            )
            request.headers.update(chatgpt_auth.subscription_headers(credentials))
            yield request

    async def async_auth_flow(self, request):
        credentials = await asyncio.to_thread(chatgpt_auth.get_credentials)
        request.headers.update(chatgpt_auth.subscription_headers(credentials))
        response = yield request
        if response.status_code == 401:
            await response.aread()
            credentials = await asyncio.to_thread(
                chatgpt_auth.get_credentials, rejected_access_token=credentials.access_token
            )
            request.headers.update(chatgpt_auth.subscription_headers(credentials))
            yield request


def generate(key, payload, *, n, timeout, on_usage):
    timeout = (
        httpx.Timeout(timeout[1], connect=timeout[0]) if isinstance(timeout, tuple) else timeout
    )
    results = []
    with OpenAI(
        base_url=chatgpt_auth.BASE_URL,
        api_key="subscription",
        max_retries=0,
        http_client=httpx.Client(auth=SubscriptionAuth(), follow_redirects=False),
        timeout=timeout,
    ) as client:
        for _ in range(n):
            parts = []
            try:
                stream = client.responses.create(**payload, stream=True, store=False)
            except AuthenticationError as error:
                raise chatgpt_auth.ChatGPTAuthError(chatgpt_auth.LOGIN_EXPIRED) from error
            except APIConnectionError as error:
                if isinstance(error.__cause__, chatgpt_auth.ChatGPTAuthError):
                    raise error.__cause__
                raise
            with stream:
                for event in stream:
                    if event.type == "response.output_text.delta":
                        parts.append(event.delta)
                    elif event.type == "response.completed":
                        if on_usage and event.response.usage:
                            on_usage(key, event.response.usage.model_dump())
                        if not parts and event.response.output_text:
                            parts.append(event.response.output_text)
                        break
                    elif event.type in {"error", "response.incomplete", "response.failed"}:
                        raise OpenAITextError("ChatGPT 文本生成失败")
                else:
                    raise OpenAITextError("ChatGPT 响应中断")
            if not parts:
                raise OpenAITextError("ChatGPT 没有返回文本")
            results.append("".join(parts))
    return results
