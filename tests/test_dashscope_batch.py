import pytest

from character_workflow.lib import job_runner, outbound_guard
from character_workflow.lib.schemas import JobParams, JobStatus
from viewer_server.routes import _create_user_job, _StudioJobCreate
from tests.fake_http_vendor import FakeVendor, png_bytes
from tests.test_dashscope_image import configure, ENDPOINT, MODEL
from tests.test_generation_recipe import _media_node, _save_nodes, create_canvas_project, NOW, submit_canvas_run


@pytest.mark.parametrize("workspace", ["studio", "canvas"])
def test_one_six_image_order_per_workspace(workspace, monkeypatch):
    monkeypatch.setattr(outbound_guard, "fetch", lambda *args, **kw: png_bytes())
    with FakeVendor() as vendor:
        configure(vendor.url)
        urls = [{"image": f"https://cdn.example/{i}.png"} for i in range(6)]
        vendor.on("POST", ENDPOINT, {"output": {"choices": [{"message": {"content": urls}}]}})
        if workspace == "studio":
            request = _StudioJobCreate(alias="百炼", model=MODEL, prompt="draw", params=JobParams(n=6))
            job = _create_user_job(request, namespace="studio")
        else:
            pid = create_canvas_project("六张候选").project_id
            node = _media_node("config", dict(mode="image", model=MODEL, alias="百炼", prompt="draw", updated_at=NOW))
            saved = _save_nodes(pid, [node], [])
            job, _ = submit_canvas_run(pid, "config", saved.revision, 6)
        done = job_runner.run_job(job.job_id)
        assert done.status == JobStatus.DONE and len(done.output_paths) == 6
        [request] = vendor.received
        assert request.json()["parameters"]["n"] == 6
