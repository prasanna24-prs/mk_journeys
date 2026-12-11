# MK JOURNEYS-V1

MK JOURNEYS is a bus ticket booking website built to make trip booking simple and convenient. Users can explore available trips, select seats, submit booking details, and receive their tickets after payment verification.

The project also includes an admin dashboard for managing bookings, trips, and payments.

## Features

### Customer
- View available trips and journey details.
- Select seats using an interactive seat layout.
- Enter passenger and booking information.
- Make payments through UPI or bank transfer.
- Receive a PDF ticket with a QR code after booking approval.
- View booking details and status.

### Admin
- Manage trips and seat availability.
- View and manage customer bookings.
- Verify payments manually.
- Approve or reject booking requests.
- Verify tickets using QR codes.

## Tech Stack

 # Technology and  Purpose 
 
 React      -  Frontend interface 
 Vite       -  Development and build tool 
 Node.js    -  Backend runtime 
 Express.js -  API handling 
 Firebase   -  Database and authentication 
 Netlify    -  Website hosting and serverless functions 

## How It Works

1. The customer selects an available trip.
2. They choose their seats and enter passenger details.
3. The customer completes the payment using the provided payment details.
4. The admin verifies the payment.
5. Once approved, the customer receives a PDF ticket containing a QR code.
6. The ticket can be checked by scanning its QR code.

## Project Structure

```text
MK-JOURNEYS/
├── src/                  # React frontend
├── netlify/
│   └── functions/        # Serverless API
├── public/               # Static assets
├── package.json
├── netlify.toml
└── README.md
```

## Local Development

Clone the repository:

```bash
git clone https://github.com/prasanna24-prs/mk_journeys.git
cd mk_journeys
```

Install dependencies:

```bash
npm install
```

Start the development server:

```bash
npm run dev
```

*Note: Firebase and environment configuration may be required to run all application features locally.*

## Deployment

The website is deployed using **Netlify**. The frontend is built with Vite, while backend API requests are handled through Netlify Functions.

## Future Improvements

- Online payment gateway integration.
- Automated WhatsApp booking notifications.
- Additional booking and trip management features.

---

**MK JOURNEYS-V1** — A simple platform for managing bus trips and ticket bookings.
