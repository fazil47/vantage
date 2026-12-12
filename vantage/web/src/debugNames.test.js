import { describe, expect, it } from "vitest";

import { functionName, typeLabel } from "./debugNames.js";

describe("typeLabel", () => {
  it("drops paths and generic arguments", () => {
    expect(typeLabel("alloc::vec::Vec<app::Pass>")).toBe("Vec");
    expect(typeLabel("app::render::Pass")).toBe("Pass");
  });
});

describe("functionName", () => {
  it("names a method by its type and itself, a function by its module and itself", () => {
    expect(functionName("<renderer_wgpu::RendererWgpu>::initialize")).toBe("RendererWgpu::initialize");
    expect(functionName("<app::Application as winit::application::ApplicationHandler>::resumed")).toBe("Application::resumed");
    expect(functionName("renderer_wgpu::render_graph::color_pass::render_triangle")).toBe("color_pass::render_triangle");
  });
});
