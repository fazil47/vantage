"""Vantage's egui plugin: what the Metal plugin cannot know of egui's
drawing, on top of it.

egui-wgpu draws with the pipeline it labels `egui_pipeline`, whose vertex
shader takes positions in screen points, y pointing down (its `vs_main`
flips y on the way to clip space). Its draws' positions are marked so,
for the page to show them the right way up."""

# The debugger's adapter, which loads this plugin.
vantage = None

PIPELINE = "egui_pipeline"


class Plugin:
    name = "egui"

    def __init__(self, session, config):
        self.session = session

    @staticmethod
    def applies(target, config):
        return target.FindFirstType("egui_wgpu::renderer::Renderer").IsValid()

    def stop(self, event):
        metal = next((plugin for plugin in self.session.plugins if plugin.name == "metal"), None)
        if metal is None:
            return
        for pipeline in metal.gpu.pipelines.values():
            if pipeline.get("label") == PIPELINE:
                pipeline["positions"] = {"yDown": True, "space": "screen points", "by": "egui"}
