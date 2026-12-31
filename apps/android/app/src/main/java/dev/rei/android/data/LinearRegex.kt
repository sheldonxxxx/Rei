package dev.rei.android.data

/**
 * Tests a surface check's text pattern in time that grows with the text, not with the ways the pattern could match it.
 * Android's own regex tries every way in turn, so `^([a-z]+\s?)*$` could hold the main thread for minutes on forty letters.
 * This follows all ways at once instead, and reads patterns as JavaScript's `u` flag does, because the server checked them
 * that way. A port of `packages/protocol/src/linear-regex.ts`.
 */
internal object LinearRegex {
    /** A pattern that repeats more than this many parts is refused. */
    private const val MaxStates = 20_000

    /** Work allowed for one test; a text that needs more does not match. */
    private const val MaxSteps = 20_000_000L
    private const val MaxCached = 200

    private val programs = object : LinkedHashMap<String, Program?>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Program?>?) = size > MaxCached
    }

    /** The last answers: a surface is resolved again for every change in it, most of them elsewhere. */
    private val answers = object : LinkedHashMap<Pair<String, String>, Boolean>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Pair<String, String>, Boolean>?) = size > MaxCached
    }

    /** Whether [pattern] matches anywhere in [text]. A pattern it cannot read or follow never matches. */
    @Synchronized
    fun test(pattern: String, text: String): Boolean = answers.getOrPut(pattern to text) {
        val program = if (pattern in programs) programs[pattern] else compile(pattern).also { programs[pattern] = it }
        program != null && Run(program, text.codePoints().toArray()).matches(0, program.start, anywhere = true)
    }

    private class Program(val states: List<State>, val start: Int)

    private fun compile(pattern: String): Program? = try {
        val builder = Builder()
        val start = builder.build(Parser(pattern).parse(), builder.add(State.Match))
        Program(builder.states, start)
    } catch (_: Unsupported) {
        null
    }

    /** Syntax that is wrong, or that cannot be followed this way (back-references, lookbehind, inline flags). */
    private class Unsupported : Exception()

    private enum class Assertion { Start, End, Word, NotWord }

    private sealed interface Node {
        class One(val test: (Int) -> Boolean) : Node
        class Cat(val items: List<Node>) : Node
        class Alt(val items: List<Node>) : Node
        class Repeat(val node: Node, val min: Int, val max: Int?) : Node
        class Assert(val kind: Assertion) : Node
        class Ahead(val node: Node, val negative: Boolean) : Node
    }

    private sealed interface State {
        class One(val test: (Int) -> Boolean, val out: Int) : State
        class Split(val outs: MutableList<Int>) : State
        class Assert(val kind: Assertion, val out: Int) : State
        class Ahead(val start: Int, val negative: Boolean, val out: Int) : State
        data object Match : State
    }

    private class Builder {
        val states = mutableListOf<State>()

        fun add(state: State): Int {
            if (states.size >= MaxStates) throw Unsupported()
            states += state
            return states.lastIndex
        }

        /** Adds the states of [node] and returns the first; when it is through, it goes on to [next]. */
        fun build(node: Node, next: Int): Int = when (node) {
            is Node.One -> add(State.One(node.test, next))
            is Node.Assert -> add(State.Assert(node.kind, next))
            is Node.Ahead -> add(State.Ahead(build(node.node, add(State.Match)), node.negative, next))
            is Node.Cat -> node.items.foldRight(next) { item, after -> build(item, after) }
            is Node.Alt -> add(State.Split(node.items.mapTo(mutableListOf()) { build(it, next) }))
            is Node.Repeat -> repeat(node, next)
        }

        private fun repeat(node: Node.Repeat, next: Int): Int {
            var after = next
            if (node.max == null) {
                val outs = mutableListOf(next)
                after = add(State.Split(outs))
                outs += build(node.node, after)
            } else {
                for (i in node.min until node.max) after = add(State.Split(mutableListOf(next, build(node.node, after))))
            }
            for (i in 0 until node.min) {
                val before = states.size
                after = build(node.node, after)
                if (states.size == before) break // nothing in it to repeat
            }
            return after
        }
    }

    private class Run(private val program: Program, private val chars: IntArray) {
        private var steps = 0L
        private val aheads = HashMap<Long, Boolean>()

        private fun wordAt(at: Int) = at in chars.indices && isWord(chars[at])

        fun matches(from: Int, first: Int, anywhere: Boolean): Boolean {
            val states = program.states
            // The position at which each state was last added, so each is looked at once per character.
            val mark = IntArray(states.size) { -1 }
            steps += states.size
            var found = false
            val stack = ArrayDeque<Int>()
            fun reach(state: Int, pos: Int, into: MutableList<Int>) {
                stack.clear()
                stack.addLast(state)
                while (stack.isNotEmpty()) {
                    val id = stack.removeLast()
                    if (mark[id] == pos) continue
                    mark[id] = pos
                    steps++
                    when (val s = states[id]) {
                        State.Match -> {
                            found = true
                            return
                        }
                        is State.One -> into += id
                        is State.Split -> s.outs.forEach(stack::addLast)
                        is State.Assert -> {
                            val holds = when (s.kind) {
                                Assertion.Start -> pos == 0
                                Assertion.End -> pos == chars.size
                                Assertion.Word -> wordAt(pos - 1) != wordAt(pos)
                                Assertion.NotWord -> wordAt(pos - 1) == wordAt(pos)
                            }
                            if (holds) stack.addLast(s.out)
                        }
                        is State.Ahead -> {
                            val seen = aheads.getOrPut(id * (chars.size + 1L) + pos) { matches(pos, s.start, anywhere = false) }
                            if (seen != s.negative) stack.addLast(s.out)
                        }
                    }
                }
            }
            var current = mutableListOf<Int>()
            reach(first, from, current)
            var pos = from
            while (pos < chars.size && !found) {
                if (steps > MaxSteps) return false
                if (current.isEmpty() && !anywhere) return false
                val next = mutableListOf<Int>()
                for (id in current) {
                    steps++
                    val s = states[id] as State.One
                    if (s.test(chars[pos])) reach(s.out, pos + 1, next)
                    if (found) return true
                }
                if (anywhere) reach(first, pos + 1, next)
                current = next
                pos++
            }
            return found
        }
    }

    private class Parser(pattern: String) {
        private val source = pattern.codePoints().toArray()
        private var at = 0

        private fun peek(ahead: Int = 0): Int = source.getOrElse(at + ahead) { -1 }
        private fun looking(text: String) = text.indices.all { peek(it) == text[it].code }
        private fun eat(char: Char): Boolean = (peek() == char.code).also { if (it) at++ }
        private fun expect(char: Char) { if (!eat(char)) throw Unsupported() }

        fun parse(): Node = alternatives().also { if (at < source.size) throw Unsupported() }

        private fun alternatives(): Node {
            val options = mutableListOf<Node>()
            var items = mutableListOf<Node>()
            while (at < source.size && peek() != ')'.code) {
                if (eat('|')) {
                    options += Node.Cat(items)
                    items = mutableListOf()
                } else items += quantified()
            }
            options += Node.Cat(items)
            return options.singleOrNull() ?: Node.Alt(options)
        }

        private fun quantified(): Node {
            val node = atom()
            val (min, max) = when {
                eat('*') -> 0 to null
                eat('+') -> 1 to null
                eat('?') -> 0 to 1
                eat('{') -> {
                    val min = number()
                    val max = if (!eat(',')) min else if (peek() == '}'.code) null else number()
                    expect('}')
                    if (max != null && max < min) throw Unsupported()
                    min to max
                }
                else -> return node
            }
            if (node is Node.Assert || node is Node.Ahead) throw Unsupported()
            eat('?') // lazy or not, the answer is the same
            return Node.Repeat(node, min, max)
        }

        private fun number(): Int {
            val from = at
            while (peek() in '0'.code..'9'.code) at++
            return String(source, from, at - from).toIntOrNull() ?: throw Unsupported()
        }

        private fun atom(): Node {
            val c = peek()
            return when (c) {
                '^'.code -> { at++; Node.Assert(Assertion.Start) }
                '$'.code -> { at++; Node.Assert(Assertion.End) }
                '('.code -> group()
                '['.code -> { at++; Node.One(charClass()) }
                '.'.code -> { at++; Node.One { it != '\n'.code && it != '\r'.code && it != 0x2028 && it != 0x2029 } }
                '\\'.code -> when (peek(1)) {
                    'b'.code -> { at += 2; Node.Assert(Assertion.Word) }
                    'B'.code -> { at += 2; Node.Assert(Assertion.NotWord) }
                    else -> escape(inClass = false).let { Node.One(it.test) }
                }
                // As with JavaScript's `u` flag, these stand for themselves only when escaped.
                '*'.code, '+'.code, '?'.code, '{'.code, '}'.code, ']'.code -> throw Unsupported()
                else -> { at++; Node.One { it == c } }
            }
        }

        private fun group(): Node {
            var ahead: Boolean? = null
            when {
                looking("(?:") -> at += 3
                looking("(?=") -> { at += 3; ahead = false }
                looking("(?!") -> { at += 3; ahead = true }
                looking("(?") -> throw Unsupported()
                else -> at++
            }
            val inner = alternatives()
            expect(')')
            return if (ahead == null) inner else Node.Ahead(inner, ahead)
        }

        private fun charClass(): (Int) -> Boolean {
            val negated = eat('^')
            val tests = mutableListOf<(Int) -> Boolean>()
            while (!eat(']')) {
                val low = classAtom()
                if (peek() == '-'.code && peek(1) != ']'.code && peek(1) != -1) {
                    at++
                    val high = classAtom()
                    val from = low.char ?: throw Unsupported()
                    val to = high.char ?: throw Unsupported()
                    if (from > to) throw Unsupported()
                    tests += { it in from..to }
                } else tests += low.test
            }
            return { char -> tests.any { it(char) } != negated }
        }

        private fun classAtom(): Escape {
            val c = peek()
            if (c == -1) throw Unsupported()
            if (c == '\\'.code) return escape(inClass = true)
            at++
            return Escape(c)
        }

        /** One escape: a single character ([char]) or a set. */
        private class Escape(val char: Int?, val test: (Int) -> Boolean) {
            constructor(char: Int) : this(char, { it == char })
        }

        private fun escape(inClass: Boolean): Escape {
            at++ // the backslash
            val c = peek()
            if (c == -1) throw Unsupported()
            at++
            return when (c.toChar().takeIf { c < 0x80 }) {
                'd' -> Escape(null, ::isDigit)
                'D' -> Escape(null) { !isDigit(it) }
                'w' -> Escape(null, ::isWord)
                'W' -> Escape(null) { !isWord(it) }
                's' -> Escape(null, ::isSpace)
                'S' -> Escape(null) { !isSpace(it) }
                'n' -> Escape('\n'.code)
                'r' -> Escape('\r'.code)
                't' -> Escape('\t'.code)
                'v' -> Escape(0x0b)
                'f' -> Escape(0x0c)
                'b' -> if (inClass) Escape(0x08) else throw Unsupported()
                '0' -> if (peek() in '0'.code..'9'.code) throw Unsupported() else Escape(0)
                'c' -> {
                    val letter = peek()
                    if (letter !in 'a'.code..'z'.code && letter !in 'A'.code..'Z'.code) throw Unsupported()
                    at++
                    Escape(letter % 32)
                }
                'x' -> Escape(hex(2))
                'u' -> Escape(unicode())
                'p', 'P' -> property(negated = c == 'P'.code)
                '-' -> if (inClass) Escape(c) else throw Unsupported()
                else -> if (c < 0x80 && c.toChar() in "^$\\.*+?()[]{}|/") Escape(c) else throw Unsupported()
            }
        }

        private fun hex(digits: Int): Int {
            if (at + digits > source.size) throw Unsupported()
            val value = String(source, at, digits).takeIf { text -> text.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' } }
            at += digits
            return value?.toInt(16) ?: throw Unsupported()
        }

        private fun unicode(): Int {
            if (eat('{')) {
                val from = at
                while (peek() != -1 && peek() != '}'.code) at++
                val value = String(source, from, at - from).takeIf { text -> text.isNotEmpty() && text.length <= 8 }?.toIntOrNull(16)
                expect('}')
                return value?.takeIf { it in 0..0x10ffff } ?: throw Unsupported()
            }
            val first = hex(4)
            // A surrogate pair written as two escapes is one character.
            if (first in 0xd800..0xdbff && looking("\\u") && peek(2) != '{'.code) {
                val back = at
                at += 2
                val second = hex(4)
                if (second in 0xdc00..0xdfff) return Character.toCodePoint(first.toChar(), second.toChar())
                at = back
            }
            return first
        }

        private fun property(negated: Boolean): Escape {
            expect('{')
            val from = at
            while (peek() != -1 && peek() != '}'.code) at++
            val name = String(source, from, at - from)
            expect('}')
            if (!name.all { it.isLetterOrDigit() || it == '_' || it == '=' }) throw Unsupported()
            // The platform knows the character properties; one character at a time it cannot be slow.
            val value = name.substringAfter('=')
            val spellings = when (name.substringBefore('=', "")) {
                "Script", "sc", "Script_Extensions", "scx" -> listOf("\\p{Script=$value}", "\\p{Is$value}")
                "General_Category", "gc" -> listOf("\\p{gc=$value}", "\\p{$value}")
                "" -> listOf("\\p{$value}", "\\p{Is$value}")
                else -> throw Unsupported()
            }
            val one = spellings.firstNotNullOfOrNull { runCatching { Regex(it) }.getOrNull() } ?: throw Unsupported()
            val seen = HashMap<Int, Boolean>()
            return Escape(null) { char ->
                if (seen.size > 4_096) seen.clear()
                seen.getOrPut(char) { one.matches(String(Character.toChars(char))) } != negated
            }
        }
    }

    private fun isDigit(char: Int) = char in '0'.code..'9'.code
    private fun isWord(char: Int) = isDigit(char) || char in 'a'.code..'z'.code || char in 'A'.code..'Z'.code || char == '_'.code
    private fun isSpace(char: Int) = char in 0x09..0x0d || char == 0x20 || char == 0xa0 || char == 0x1680 || char in 0x2000..0x200a ||
        char == 0x2028 || char == 0x2029 || char == 0x202f || char == 0x205f || char == 0x3000 || char == 0xfeff
}
