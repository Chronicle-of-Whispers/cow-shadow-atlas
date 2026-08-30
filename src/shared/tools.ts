function toAlphabetic(_numString: string): string
{
    let num = BigInt(_numString); // Support large numbers
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let result = '';

    while (num > 0) {
        const remainder = Number(num % 26n); // Get the remainder for base-26
        result = letters[remainder] + result;
        num = num / 26n;
    }

    return result || 'A'; // Return 'A' if the number is zero
}

function generateRandomLetters(_length: number): string
{
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let result = '';
    for (let i = 0; i < _length; i++) {
        result += letters.charAt(Math.floor(Math.random() * letters.length));
    }
    return result;
}

function generateTimestampId(_date = new Date()): string
{
    const year = _date.getFullYear();
    const month = String(_date.getMonth() + 1).padStart(2, '0');
    const day = String(_date.getDate()).padStart(2, '0');
    const hours = String(_date.getHours()).padStart(2, '0');
    const minutes = String(_date.getMinutes()).padStart(2, '0');
    const seconds = String(_date.getSeconds()).padStart(2, '0');
    const milliseconds = String(_date.getMilliseconds()).padStart(3, '0');

    return `${year}${month}${day}${hours}${minutes}${seconds}${milliseconds}`;
}

// Letters-only id (base-26 timestamp plus 6 random letters) so it is safe to use
// verbatim as a folder name and inside URLs.
export function generateUniqueId(_date = new Date()): string
{
    return `${toAlphabetic(generateTimestampId(_date))}${generateRandomLetters(6)}`;
}
