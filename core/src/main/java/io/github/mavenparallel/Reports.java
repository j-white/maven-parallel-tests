package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static java.nio.charset.StandardCharsets.UTF_8;

import java.io.IOException;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.xml.XMLConstants;
import javax.xml.parsers.ParserConfigurationException;
import javax.xml.parsers.SAXParserFactory;
import org.xml.sax.Attributes;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;
import org.xml.sax.helpers.AttributesImpl;
import org.xml.sax.helpers.DefaultHandler;

/** Reads individual Surefire and Failsafe outcomes, never inferring cases from suite totals. */
public final class Reports {
    private static final String DISALLOW_DOCTYPE = "http://apache.org/xml/features/disallow-doctype-decl";
    private static final String EXTERNAL_GENERAL_ENTITIES = "http://xml.org/sax/features/external-general-entities";
    private static final String EXTERNAL_PARAMETER_ENTITIES = "http://xml.org/sax/features/external-parameter-entities";

    private static final String SUITES_TAG = "testsuites";
    private static final String SUITE_TAG = "testsuite";
    private static final String CASE_TAG = "testcase";
    private static final String FAILURE_TAG = "failure";
    private static final String ERROR_TAG = "error";
    private static final String FLAKY_FAILURE_TAG = "flakyFailure";
    private static final String FLAKY_ERROR_TAG = "flakyError";
    private static final String RERUN_FAILURE_TAG = "rerunFailure";
    private static final String RERUN_ERROR_TAG = "rerunError";

    private static final String NAME_ATTR = "name";
    private static final String CLASSNAME_ATTR = "classname";
    private static final String TYPE_ATTR = "type";
    private static final String MESSAGE_ATTR = "message";
    private static final String TIME_ATTR = "time";
    private static final String TESTS_ATTR = "tests";
    private static final List<String> COUNT_ATTRS = List.of(TESTS_ATTR, FAILURES, ERRORS, SKIPPED);

    private static final int MAX_TRACE_CHARS = 16_384;
    private static final int MAX_MESSAGE_CHARS = 1_000;
    private static final int MAX_TYPE_CHARS = 256;

    private Reports() {}

    public static String outerClass(String classname) {
        int nested = classname.indexOf('$');
        return nested < 0 ? classname : classname.substring(0, nested);
    }

    public static List<Suite> read(Path dir, List<String> issues) {
        if (Files.notExists(dir)) return List.of();
        List<Path> files = new ArrayList<>();
        try {
            Files.walkFileTree(dir, new SimpleFileVisitor<>() {
                @Override
                public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                    String name = file.getFileName().toString();
                    if (attrs.isRegularFile() && name.startsWith(REPORT_PREFIX) && name.endsWith(REPORT_SUFFIX)) {
                        files.add(file);
                    }
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult visitFileFailed(Path file, IOException error) {
                    issues.add("Cannot access " + file + ": " + error.getMessage());
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult postVisitDirectory(Path path, IOException error) {
                    if (error != null) issues.add("Cannot list files in " + path + ": " + error.getMessage());
                    return FileVisitResult.CONTINUE;
                }
            });
        } catch (IOException error) {
            issues.add("Cannot list files in " + dir + ": " + error.getMessage());
        }

        files.sort(null);
        List<Suite> suites = new ArrayList<>();
        for (Path file : files) {
            try {
                suites.addAll(parse(file));
            } catch (IOException error) {
                issues.add("Unreadable JUnit report " + file + ": " + error.getMessage());
            }
        }
        return suites;
    }

    public static List<Suite> parse(Path path) throws IOException {
        var factory = SAXParserFactory.newDefaultInstance();
        try (var stream = Files.newInputStream(path)) {
            factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
            factory.setFeature(DISALLOW_DOCTYPE, true);
            factory.setFeature(EXTERNAL_GENERAL_ENTITIES, false);
            factory.setFeature(EXTERNAL_PARAMETER_ENTITIES, false);
            var parser = factory.newSAXParser();
            parser.setProperty(XMLConstants.ACCESS_EXTERNAL_DTD, "");
            var source = new InputSource(stream);
            source.setEncoding(UTF_8.name());
            var handler = new Handler(path);
            parser.parse(source, handler);
            if (handler.suites.isEmpty()) throw new IOException("No JUnit testsuites found");
            return handler.suites;
        } catch (ParserConfigurationException | SAXException error) {
            throw new IOException(error.getMessage(), error);
        }
    }

    private static final class Handler extends DefaultHandler {
        private final Path path;
        private final List<Suite> suites = new ArrayList<>();
        private final ArrayDeque<String> stack = new ArrayDeque<>();
        private Attributes suite;
        private List<Case> cases;
        private TestCase test;
        private boolean inFailure;

        Handler(Path path) {
            this.path = path;
        }

        @Override
        public void startElement(String uri, String local, String tag, Attributes attrs) throws SAXException {
            String parent = stack.peek();
            if (parent == null && !tag.equals(SUITE_TAG) && !tag.equals(SUITES_TAG)) {
                throw new SAXException("Expected a JUnit testsuite or testsuites root");
            }
            stack.push(tag);
            switch (tag) {
                case SUITES_TAG -> {
                    if (parent != null && !parent.equals(SUITES_TAG)) throw new SAXException("Invalid JUnit testsuites");
                }
                case SUITE_TAG -> {
                    if ((parent != null && !parent.equals(SUITES_TAG))
                            || attrs.getValue(NAME_ATTR) == null || attrs.getValue(NAME_ATTR).isBlank()) {
                        throw new SAXException("Invalid JUnit testsuite");
                    }
                    suite = new AttributesImpl(attrs);
                    cases = new ArrayList<>();
                }
                case CASE_TAG -> {
                    if (!SUITE_TAG.equals(parent)) throw new SAXException("Invalid JUnit testcase");
                    test = new TestCase(attrs, suite.getValue(NAME_ATTR));
                }
                case FLAKY_FAILURE_TAG, FLAKY_ERROR_TAG, RERUN_FAILURE_TAG, RERUN_ERROR_TAG ->
                        throw new SAXException("Flaky or retried test (" + tag + ")"
                                + (test == null ? "" : ": " + test.classname + "#" + test.name));
                case FAILURE_TAG, ERROR_TAG, SKIPPED -> {
                    if (!CASE_TAG.equals(parent) || !test.outcome.equals(PASSED)) {
                        throw new SAXException("Invalid " + tag + " element");
                    }
                    inFailure = !tag.equals(SKIPPED);
                    if (inFailure) {
                        test.outcome = tag.equals(FAILURE_TAG) ? FAILURES : ERRORS;
                        test.type = attrs.getValue(TYPE_ATTR);
                        test.message = attrs.getValue(MESSAGE_ATTR);
                    } else {
                        test.outcome = SKIPPED;
                    }
                }
            }
        }

        @Override
        public void characters(char[] chars, int start, int length) {
            // Ignore properties and logs; only retain a bounded prefix of each stack trace.
            if (inFailure) test.body.append(chars, start, Math.min(length, MAX_TRACE_CHARS - test.body.length()));
        }

        @Override
        public void endElement(String uri, String local, String tag) throws SAXException {
            stack.pop();
            switch (tag) {
                case FAILURE_TAG, ERROR_TAG -> inFailure = false;
                case CASE_TAG -> {
                    cases.add(test.finish(suite.getValue(NAME_ATTR)));
                    test = null;
                }
                case SUITE_TAG -> {
                    checkCounts(suite, cases);
                    suites.add(new Suite(path, suite.getValue(NAME_ATTR), cases, time(suite.getValue(TIME_ATTR))));
                }
            }
        }
    }

    private static double time(String raw) {
        if (raw == null) return 0;
        try {
            double seconds = Double.parseDouble(raw);
            return seconds > 0 && seconds <= MAX_SUITE_SECONDS ? seconds : 0;
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    private static void checkCounts(Attributes suite, List<Case> cases) throws SAXException {
        String name = suite.getValue(NAME_ATTR);
        for (String key : COUNT_ATTRS) {
            String raw = suite.getValue(key);
            if (raw == null) continue;
            long declared;
            try {
                declared = Long.parseLong(raw.strip());
            } catch (NumberFormatException error) {
                throw new SAXException("Invalid " + key + " in " + name, error);
            }
            if (declared < 0 || declared > MAX_SAFE_INTEGER) {
                throw new SAXException("Invalid " + key + " in " + name);
            }
            if (declared > 0 && cases.isEmpty()) throw new SAXException("Missing test cases in " + name);
            // Maven can report zero on an outer suite containing real nested cases.
            long found = key.equals(TESTS_ATTR) ? cases.size()
                    : cases.stream().filter(test -> test.outcome().equals(key)).count();
            if (declared > found) {
                throw new SAXException("Inconsistent " + key + " in " + name
                        + ": declared " + declared + ", found " + found);
            }
        }
    }

    private static final Pattern NESTED = Pattern.compile("(?U)[^$\\s]+\\$\\S+");
    private static final Pattern EXCEPTION = Pattern.compile(
            "(?m)^((?:[\\w$]++\\.)*+[\\w$]*(?:Exception|Error|Throwable))(?=:|$)");
    private static final Pattern TRACE = Pattern.compile(
            "(?m)^[ \\t]*(?:at \\S+\\(|Caused by:|Suppressed:|\\.\\.\\. \\d+ more)");
    private static final Pattern CAUSE = Pattern.compile("(?m)^[ \\t]*Caused by:[ \\t]*");
    private static final Pattern FRAME = Pattern.compile(
            "(?m)^[ \\t]*at (?:[^\\s/]+/)?([^\\s(]+)\\.[^.(\\s]+\\(([^():\\r\\n]+:\\d+)\\)");

    private static String exceptionMessage(String text) {
        Matcher trace = TRACE.matcher(text);
        String message = (trace.find() ? text.substring(0, trace.start()) : text).strip();
        return message.length() > MAX_MESSAGE_CHARS ? message.substring(0, MAX_MESSAGE_CHARS) + "…" : message;
    }

    private static final class TestCase {
        final String classname;
        final String name;
        final StringBuilder body = new StringBuilder();
        String outcome = PASSED;
        String type;
        String message;

        TestCase(Attributes attrs, String suite) throws SAXException {
            name = attrs.getValue(NAME_ATTR);
            String owner = attrs.getValue(CLASSNAME_ATTR);
            if (name == null || (name.isEmpty() && owner == null)) throw new SAXException("Invalid JUnit testcase");
            classname = owner == null ? suite : owner;
        }

        Case finish(String suite) throws SAXException {
            // Surefire emits one unnamed skip for each disabled nested container.
            boolean nestedSkip = name.isEmpty() && outcome.equals(SKIPPED) && NESTED.matcher(classname).matches();
            if (classname.isBlank() || (name.isBlank() && !nestedSkip)) {
                throw new SAXException("Invalid JUnit testcase in " + suite);
            }
            if (outcome.equals(PASSED) || outcome.equals(SKIPPED)) {
                return new Case(classname, name, outcome, null, null, null, null);
            }

            String explicit = message == null ? "" : message.strip();
            String text = body.toString().strip();
            if (text.isEmpty()) text = explicit;
            if (type == null || type.isBlank()) {
                Matcher inferred = EXCEPTION.matcher(text);
                type = inferred.find() ? inferred.group(1) : null;
            } else {
                type = type.strip();
            }
            String reason = exceptionMessage(explicit.isEmpty() ? text : explicit);
            if (type != null && reason.startsWith(type + ":")) reason = reason.substring(type.length() + 1).strip();
            if (reason.isEmpty() || reason.equals(type)) reason = null;
            if (type != null && type.length() > MAX_TYPE_CHARS) type = type.substring(0, MAX_TYPE_CHARS);

            Matcher causes = CAUSE.matcher(text);
            int lastCause = -1;
            while (causes.find()) lastCause = causes.end();
            String cause = lastCause < 0 ? null : exceptionMessage(text.substring(lastCause));
            String location = null;
            Matcher frames = FRAME.matcher(body);
            while (frames.find()) {
                if (outerClass(frames.group(1)).equals(outerClass(classname))) {
                    location = frames.group(2);
                    break;
                }
            }
            return new Case(classname, name, outcome, type, reason, cause, location);
        }
    }
}
