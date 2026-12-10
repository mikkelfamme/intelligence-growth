import { z } from "zod"
import { Amount, amountSchema, DomainError } from "./metrics"

const functions = ["sum", "gennemsnit", "min", "max", "coalesce", "safe_divide"] as const
type FunctionName = typeof functions[number]
type Binary = "+" | "-" | "*" | "/"
type Ast =
  | { kind: "number"; value: string }
  | { kind: "field"; name: string }
  | { kind: "negate"; value: Ast }
  | { kind: "operation"; operator: Binary; left: Ast; right: Ast }
  | { kind: "call"; name: FunctionName; args: Ast[] }

type Token = { kind: "number" | "name" | "symbol"; value: string }
const expressionLimit = 2000
const tokenLimit = 300
const unitPattern = /^(?:[A-Za-z][A-Za-z_0-9]{0,39}|%)$/
const formulaValueSchema = z.object({ value: amountSchema.nullable(), unit: z.string().regex(unitPattern) })
export type FormulaValue = z.infer<typeof formulaValueSchema>
export type FormulaFields = Record<string, FormulaValue | FormulaValue[]>

function isFunction(value: string): value is FunctionName {
  return (functions as readonly string[]).includes(value)
}

function syntax(message: string): never {
  throw new DomainError("formula_syntax", message)
}

function tokenize(expression: string) {
  if (!expression.trim() || expression.length > expressionLimit) syntax("Formlen skal have mellem 1 og 2.000 tegn.")
  const tokens: Token[] = []
  const scanner = /\s*(?:(\d+(?:\.\d+)?|\.\d+)|([A-Za-z_][A-Za-z_0-9]*)|([()+\-*/,]))/y
  let position = 0
  while (position < expression.length) {
    if (!expression.slice(position).trim()) break
    scanner.lastIndex = position
    const match = scanner.exec(expression)
    if (!match) syntax(`Formlen indeholder et ugyldigt tegn ved position ${position + 1}.`)
    const [, number, name, symbol] = match
    tokens.push(number ? { kind: "number", value: number } : name ? { kind: "name", value: name } : { kind: "symbol", value: symbol })
    if (tokens.length > tokenLimit) syntax("Formlen indeholder for mange led.")
    position = scanner.lastIndex
  }
  return tokens
}

const precedence: Record<Binary, number> = { "+": 1, "-": 1, "*": 2, "/": 2 }

export function parseFormula(expression: string): Ast {
  const tokens = tokenize(expression)
  let index = 0
  function expect(value: string) {
    if (tokens[index]?.value !== value) syntax(`Formlen mangler ${value}.`)
    index++
  }
  function readExpression(minimum: number, depth: number): Ast {
    if (depth > 32) syntax("Formlen har for mange indlejrede parenteser.")
    let left = readTerm(depth)
    while (index < tokens.length) {
      const next = tokens[index].value
      if (!Object.hasOwn(precedence, next) || precedence[next as Binary] < minimum) break
      index++
      const operator = next as Binary
      const right = readExpression(precedence[operator] + 1, depth + 1)
      left = { kind: "operation", operator, left, right }
    }
    return left
  }
  function readTerm(depth: number): Ast {
    if (depth > 32) syntax("Formlen har for mange indlejrede led.")
    const token = tokens[index++]
    if (!token) syntax("Formlen mangler et led.")
    if (token.value === "-" || token.value === "+") {
      const value = readTerm(depth + 1)
      return token.value === "-" ? { kind: "negate", value } : value
    }
    if (token.value === "(") {
      const term = readExpression(0, depth + 1)
      expect(")")
      return term
    }
    if (token.kind === "number") return { kind: "number", value: token.value }
    if (token.kind !== "name") syntax("Forventede et tal, en parentes eller et godkendt felt.")
    if (tokens[index]?.value !== "(") return { kind: "field", name: token.value }
    const name = token.value
    if (!isFunction(name)) syntax(`Funktionen ${name} er ikke tilladt.`)
    index++
    const args: Ast[] = [readExpression(0, depth + 1)]
    while (tokens[index]?.value === ",") {
      index++
      args.push(readExpression(0, depth + 1))
    }
    expect(")")
    if (name === "safe_divide" && args.length !== 2) syntax("safe_divide kræver præcis to led.")
    return { kind: "call", name, args }
  }
  const ast = readExpression(0, 0)
  if (index < tokens.length) syntax(`Uventet symbol ${tokens[index]?.value}.`)
  return ast
}

type DecimalValue = InstanceType<typeof Amount>
type Unit = Record<string, number>
type Scalar = { value: DecimalValue | null; unit: Unit; reason?: string; zeroLiteral?: boolean }
type Outcome = Scalar | Scalar[]

function sameUnits(left: Unit, right: Unit): boolean {
  const names = new Set([...Object.keys(left), ...Object.keys(right)])
  return [...names].every((name) => left[name] === right[name])
}

function combineUnits(left: Unit, right: Unit, direction: number): Unit {
  const entries = new Map(Object.entries(left))
  for (const [unit, exponent] of Object.entries(right)) {
    const combined = (entries.get(unit) ?? 0) + exponent * direction
    if (combined) entries.set(unit, combined)
    else entries.delete(unit)
  }
  return Object.fromEntries(entries)
}

function showUnit(unit: Unit) {
  const entries = Object.entries(unit).sort(([a], [b]) => a.localeCompare(b))
  const display = (direction: number) => entries.filter(([, exponent]) => Math.sign(exponent) === direction).map(([name, exponent]) => (
    Math.abs(exponent) === 1 ? name : `${name}^${Math.abs(exponent)}`
  )).join("*")
  const numerator = display(1)
  const denominator = display(-1)
  return denominator ? `${numerator || "1"}/${denominator}` : numerator || "scalar"
}

function scalar(value: Outcome): Scalar {
  if (Array.isArray(value)) {
    throw new DomainError("formula_sequence", "Opsummer målefeltet med sum eller en anden aggregering før beregningen.")
  }
  return value
}

function unify(values: Scalar[]): Unit {
  const nonLiteral = values.find((item) => !item.zeroLiteral)
  if (!nonLiteral) return {}
  if (values.some((item) => !item.zeroLiteral && !sameUnits(item.unit, nonLiteral.unit))) {
    throw new DomainError("incompatible_unit", "Beregningen kræver sammenlignelige enheder.")
  }
  return nonLiteral.unit
}

function cell(input: FormulaValue): Scalar {
  const item = formulaValueSchema.parse(input)
  const unit = item.unit === "scalar" ? {} : { [item.unit]: 1 }
  return { value: item.value === null ? null : new Amount(item.value), unit, reason: item.value === null ? "missing_value" : undefined }
}

function divide(left: Scalar, right: Scalar): Scalar {
  const unit = combineUnits(left.unit, right.unit, -1)
  if (right.value?.isZero()) return { value: null, unit, reason: "zero_denominator" }
  if (left.value === null || right.value === null) return { value: null, unit, reason: left.reason ?? right.reason ?? "missing_value" }
  return { value: left.value.div(right.value), unit }
}

function evaluate(ast: Ast, fields: FormulaFields): Outcome {
  switch (ast.kind) {
    case "number": {
      const value = new Amount(ast.value)
      return { value, unit: {}, zeroLiteral: value.isZero() }
    }
    case "field": {
      if (!Object.hasOwn(fields, ast.name)) {
        throw new DomainError("unknown_field", `Feltet ${ast.name} er ikke tilgængeligt i denne formel.`)
      }
      const value = fields[ast.name]
      return Array.isArray(value) ? value.map(cell) : cell(value)
    }
    case "negate": {
      const value = scalar(evaluate(ast.value, fields))
      return { ...value, value: value.value?.neg() ?? null }
    }
    case "operation": {
      const left = scalar(evaluate(ast.left, fields))
      const right = scalar(evaluate(ast.right, fields))
      if (ast.operator === "/") return divide(left, right)
      const unit = ast.operator === "*" ? combineUnits(left.unit, right.unit, 1) : unify([left, right])
      if (left.value === null || right.value === null) return { value: null, unit, reason: left.reason ?? right.reason ?? "missing_value" }
      if (ast.operator === "+") return { value: left.value.plus(right.value), unit }
      if (ast.operator === "-") return { value: left.value.minus(right.value), unit }
      return { value: left.value.times(right.value), unit }
    }
    case "call": {
      const values = ast.args.map((arg) => evaluate(arg, fields))
      if (ast.name === "safe_divide") return divide(scalar(values[0]), scalar(values[1]))
      const flat = values.flat()
      const unit = unify(flat)
      if (ast.name === "coalesce") {
        if (values.some(Array.isArray)) throw new DomainError("formula_sequence", "coalesce kræver enkelte værdier.")
        return { value: flat.find((item) => item.value !== null)?.value ?? null, unit, reason: "missing_value" }
      }
      if (!flat.length || flat.some((item) => item.value === null)) return { value: null, unit, reason: "missing_value" }
      const known = flat.map((item) => item.value!)
      if (ast.name === "min") return { value: Amount.min(...known), unit }
      if (ast.name === "max") return { value: Amount.max(...known), unit }
      const sum = known.reduce((total, item) => total.plus(item), new Amount(0))
      return { value: ast.name === "sum" ? sum : sum.div(known.length), unit }
    }
  }
}

export function calculateFormula(expression: string, fields: FormulaFields) {
  const ast = parseFormula(expression)
  const outcome = scalar(evaluate(ast, fields))
  return {
    value: outcome.value?.toString() ?? null,
    unit: showUnit(outcome.unit),
    reason: outcome.value === null ? outcome.reason ?? "missing_value" : null,
    formulaVersion: 1,
    ast,
  }
}
