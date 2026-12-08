"""Submit the already approved node and retrieve its outputs under the original identity."""
from __future__ import annotations

import logging
import time
from pathlib import Path
from uuid import uuid4

from .. import jimeng_edition as editions
from .. import jimeng_cli as cli, jimeng_cli_contract as contract, jimeng_cli_errors as errors
from .. import jimeng_quotes as quotes
from .image_output import image_extension


class QuoteRejected(contract.CliError):
    pass


def _price_changed(result):
    ceiling = contract.new_ceiling(result.payload)
    return QuoteRejected(contract.NO_QUOTE if ceiling is None else f"即梦报价已变为 {ceiling} 积分，请重新生成")


def _token(row, cancel):
    """node run 不接受 --credit-ceiling（CLI 1.5.1 schema）：先用报价积分作上限 node confirm 换 token。

    confirm 只签发批准、不提交，失败时还没有任何提交，可以直接让 Job 失败。token 只在内存里用。
    """
    args = ["node", "confirm", "--project-id", row["project_id"], "--node-id", row["node_id"],
            "--credit-ceiling", str(row["credits"])]
    try:
        result = cli.run(args, timeout=60, should_cancel=cancel)
    except TimeoutError:
        raise contract.CliError(contract.NO_QUOTE) from None
    if result.exit_code == 10:
        raise _price_changed(result)
    if contract.needs_upgrade(result.payload):
        raise contract.CliError(contract.UPDATE)
    return contract.credit_token(result.checked())


def _submit(row, submit_id, token, cancel):
    args = ["node", "run", "--project-id", row["project_id"], "--node-id", row["node_id"],
            "--submit-id", submit_id, "--credit-token", token]
    try:
        result = cli.run(args, timeout=60, should_cancel=cancel)
    except TimeoutError:
        return
    if result.exit_code == 0:
        if contract.submission_id(result.payload) != submit_id:
            logging.getLogger(__name__).warning("即梦提交回执缺少匹配的 submitId，将按本地提交号续查")
        return
    if result.exit_code == 10:
        raise _price_changed(result)
    if contract.needs_upgrade(result.payload):
        raise contract.CliError(contract.UPDATE)
    if (result.payload is None or result.exit_code in (1, 20)
            or contract.error_code(result.payload) in (40012, 20089)):
        return
    result.checked()


def _wait(row, submit_id, kind, cancel):
    deadline = time.monotonic() + (900 if kind == "image" else 3600)
    while (remaining := deadline - time.monotonic()) > 0:
        if cancel and cancel():
            raise contract.CliError(errors.CANCELED)
        try:
            result = cli.run(["operation", "wait", submit_id, "--project-id", row["project_id"],
                              "--timeout", "60s"], timeout=min(90, remaining), should_cancel=cancel)
        except TimeoutError:
            continue
        if cancel and cancel():
            raise contract.CliError(errors.CANCELED)
        if result.exit_code == 20 or contract.error_code(result.payload) == 40011:
            continue
        payload = result.checked()
        state, resubmittable = contract.operation(payload)
        if state == "awaiting_confirmation":
            if not resubmittable or not quotes.mark_resubmission(row):
                raise contract.CliError(contract.NO_QUOTE)
            _submit(row, submit_id, _token(row, cancel), cancel)
        elif state in ("pending", "running"):
            time.sleep(min(.5, remaining))
        elif state == "succeeded":
            if resources := contract.outputs(payload):
                return resources
            raise contract.CliError("即梦没有返回成功的生成结果")
        elif state == "failed":
            raise errors.service_error(contract.operation_error(payload) or 1, contract.request_id(payload))
        else:
            raise contract.unreadable(f"operation wait: 未知 state {state!r}")
    raise contract.CliError(errors.WAIT_TIMEOUT)


def _render(kind, *, job_id, params, output_dir, on_task_id=None, on_params_changed=None,
            should_cancel=None, **_):
    row = quotes.claimed(params.get("jimeng_quote_id"), job_id)
    with editions.using(editions.from_id(row.get("cli_edition"))):
        return _run_claimed(kind, row, job_id, params, output_dir, on_task_id, on_params_changed, should_cancel)


def _run_claimed(kind, row, job_id, params, output_dir, on_task_id, on_params_changed, should_cancel):
    ids = params.get("provider_task_ids")
    try:
        if ids:
            submit_id = ids[0]
        else:
            # 先拿批准 token（不提交），再落盘 submitId、再提交：confirm 失败时 Job 里没有提交号，不会被当成可续查。
            token = _token(row, should_cancel)
            submit_id = str(uuid4())
            params["jimeng_cli"] = {k: row[k] for k in ("project_id", "node_id")}
            params["provider_task_ids"] = [submit_id]
            if on_task_id:
                on_task_id(submit_id)
            else:
                on_params_changed()
            _submit(row, submit_id, token, should_cancel)
        resources = _wait(row, submit_id, kind, should_cancel)
        paths = []
        for index, resource in enumerate(resources):
            # The remote resource ID is opaque. Only locally generated names enter the filesystem.
            path = Path(output_dir) / f"result-{index}.{'png' if kind == 'image' else 'mp4'}"
            result = cli.run(["resource", "download", resource, "--project-id", row["project_id"],
                              "--output", str(path)], timeout=300, should_cancel=should_cancel)
            receipt = result.checked() if result.exit_code or result.payload is not None else None
            size, sha = contract.download_receipt(receipt)
            if (not path.is_file() or (size is not None and path.stat().st_size != size)
                    or (sha is not None and quotes.sha(path) != sha)):
                raise contract.CliError("即梦下载结果校验失败")
            if kind == "image":
                with path.open("rb") as stream:
                    dest = path.with_suffix(image_extension(stream.read(16)))
                path = path.rename(dest) if dest != path else path
            paths.append(str(path))
        return paths
    except QuoteRejected:
        from ..jobs import update_job_params
        params["jimeng_cli"] = {**(params.get("jimeng_cli") or {}), "rejected": True}
        update_job_params(job_id, params)
        raise
    finally:
        cli.invalidate()


def render(**kwargs):
    return _render("image", **kwargs)


def render_video(**kwargs):
    return _render("video", **kwargs)
