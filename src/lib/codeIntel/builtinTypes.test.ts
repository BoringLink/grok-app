import { describe, expect, it } from "vitest";
import { isBuiltinTypeName } from "./builtinTypes";

describe("isBuiltinTypeName", () => {
  it("recognizes TypeScript primitives", () => {
    expect(isBuiltinTypeName("typescript", "string")).toBe(true);
    expect(isBuiltinTypeName("typescript", "number")).toBe(true);
    expect(isBuiltinTypeName("typescript", "unknown")).toBe(true);
    expect(isBuiltinTypeName("typescript", "undefined")).toBe(true);
  });

  it("leaves project and library type names linkable", () => {
    expect(isBuiltinTypeName("typescript", "Port")).toBe(false);
    expect(isBuiltinTypeName("typescript", "AppWorkbench")).toBe(false);
    expect(isBuiltinTypeName("typescript", "Record")).toBe(false);
    // `String` is the wrapper object with real declarations, `string` is not.
    expect(isBuiltinTypeName("typescript", "String")).toBe(false);
  });

  it("covers other language servers", () => {
    expect(isBuiltinTypeName("python", "str")).toBe(true);
    expect(isBuiltinTypeName("python", "list")).toBe(true);
    expect(isBuiltinTypeName("python", "MyModel")).toBe(false);
    expect(isBuiltinTypeName("rust", "i32")).toBe(true);
    expect(isBuiltinTypeName("rust", "String")).toBe(false);
    expect(isBuiltinTypeName("go", "string")).toBe(true);
    expect(isBuiltinTypeName("go", "uint32")).toBe(true);
    expect(isBuiltinTypeName("java", "int")).toBe(true);
    expect(isBuiltinTypeName("java", "MyService")).toBe(false);
    expect(isBuiltinTypeName("csharp", "string")).toBe(true);
    expect(isBuiltinTypeName("swift", "Int")).toBe(true);
    expect(isBuiltinTypeName("kotlin", "Long")).toBe(true);
    expect(isBuiltinTypeName("c", "unsigned")).toBe(true);
  });

  it("normalizes aliases and casing of the language id", () => {
    expect(isBuiltinTypeName("TypeScript", "string")).toBe(true);
    expect(isBuiltinTypeName("ts", "string")).toBe(true);
    expect(isBuiltinTypeName("py", "str")).toBe(true);
    expect(isBuiltinTypeName("c++", "int")).toBe(true);
    expect(isBuiltinTypeName("c#", "string")).toBe(true);
  });

  it("keeps every word linkable when the language is unknown", () => {
    expect(isBuiltinTypeName("plaintext", "string")).toBe(false);
    expect(isBuiltinTypeName("", "string")).toBe(false);
    expect(isBuiltinTypeName(null, "string")).toBe(false);
    expect(isBuiltinTypeName("typescript", "")).toBe(false);
  });

  it("does not treat JavaScript identifiers as primitives", () => {
    // In JavaScript `string` is a variable name, not a type.
    expect(isBuiltinTypeName("javascript", "string")).toBe(false);
  });
});
