<?php
declare(strict_types=1);

$raw = stream_get_contents(STDIN);
$data = json_decode($raw ?: "", true);
if (!is_array($data)) {
    fwrite(STDERR, "bad request\n");
    exit(1);
}

$to = (string) ($data["to"] ?? "");
$subject = (string) ($data["subject"] ?? "");
$text = (string) ($data["text"] ?? "");
$from = (string) ($data["from"] ?? "");
$html = (string) ($data["html"] ?? "");
$qr = (string) ($data["qr"] ?? "");

if (!preg_match('/^[^\s@]+@[^\s@]+\.[^\s@]+$/', $to)) {
    fwrite(STDERR, "bad address\n");
    exit(1);
}
if (!preg_match('/^LotVPN <noreply@([A-Za-z0-9.-]+)>$/', $from, $match)) {
    fwrite(STDERR, "bad sender\n");
    exit(1);
}
if ($subject === "" || $text === "" || preg_match('/[\r\n]/', $subject . $from . $to)) {
    fwrite(STDERR, "bad header\n");
    exit(1);
}
if (strlen($html) > 20000 || strlen($qr) > 200000 || ($qr !== "" && !preg_match('/^[A-Za-z0-9+\/=]+$/', $qr))) {
    fwrite(STDERR, "bad body\n");
    exit(1);
}

$encoded = "=?UTF-8?B?" . base64_encode($subject) . "?=";
if ($html === "" && $qr === "") {
    $headers = "From: {$from}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n";
    $body = $text;
} else {
    $related = bin2hex(random_bytes(8));
    $alt = bin2hex(random_bytes(8));
    $headers = "From: {$from}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=\"{$related}\"\r\n";
    $body = "--{$related}\r\nContent-Type: multipart/alternative; boundary=\"{$alt}\"\r\n\r\n";
    $body .= "--{$alt}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n{$text}\r\n";
    if ($html !== "") {
        $body .= "--{$alt}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n{$html}\r\n";
    }
    $body .= "--{$alt}--\r\n";
    if ($qr !== "") {
        $folded = trim(chunk_split($qr, 76, "\r\n"));
        $body .= "--{$related}\r\nContent-Type: image/png\r\nContent-Transfer-Encoding: base64\r\nContent-ID: <qr@lotvknp.top>\r\nContent-Disposition: inline; filename=\"qr.png\"\r\n\r\n{$folded}\r\n";
    }
    $body .= "--{$related}--\r\n";
}

$ok = mail($to, $encoded, $body, $headers, "-fnoreply@{$match[1]}");
if (!$ok) {
    fwrite(STDERR, "mail() failed\n");
    exit(1);
}
